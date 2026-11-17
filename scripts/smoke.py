#!/usr/bin/env python3
"""Black-box smoke checks for PureBoard, using only Python's standard library.

Usage:
    PUREBOARD_SMOKE_PASSWORD=... python3 scripts/smoke.py --url http://127.0.0.1:8080

The password is read only from the environment and is never printed. Each run
creates uniquely named SMOKE items and removes its own items in a finally block.
Global settings and pre-existing items are left alone. --max-file-bytes enables
an optional rejection check intended for a dedicated low-limit test instance.
--ca-file trusts a supplied local test CA; TLS verification is always enabled.
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.message import Message
import http.client
import http.cookiejar
import json
import os
import ssl
import sys
import time
from typing import Iterable
import urllib.error
import urllib.parse
import urllib.request
import uuid


class SmokeFailure(Exception):
    """A failure whose message is safe to print without revealing credentials."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        # Never forward the login body or session to a redirected destination.
        return None


@dataclass
class Response:
    status: int
    headers: Message
    body: bytes

    def json(self):
        try:
            return json.loads(self.body)
        except (ValueError, UnicodeDecodeError):
            raise SmokeFailure("Expected a JSON response; response body omitted") from None


class Client:
    def __init__(self, base: str, tls_context: ssl.SSLContext):
        self.base = base
        self.tls_context = tls_context
        self.cookies = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            NoRedirect(), urllib.request.HTTPCookieProcessor(self.cookies),
            urllib.request.HTTPSHandler(context=tls_context),
        )

    def request(
        self,
        method: str,
        path: str,
        *,
        payload=None,
        data: bytes | Iterable[bytes] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Response:
        request_headers = {"Origin": self.base, "Accept": "application/json"}
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            request_headers["Content-Type"] = "application/json"
        request_headers.update(headers or {})
        request = urllib.request.Request(
            self.base + path, data=data, headers=request_headers, method=method
        )
        try:
            response = self.opener.open(request, timeout=20)
        except urllib.error.HTTPError as error:
            response = error
        except urllib.error.URLError as error:
            if isinstance(error.reason, ssl.SSLCertVerificationError):
                raise SmokeFailure("TLS certificate verification failed; use --ca-file for a trusted local test CA") from None
            raise SmokeFailure(f"Transport failure during {method} {path.split('?')[0]}") from None
        except (OSError, ValueError, http.client.HTTPException):
            raise SmokeFailure(f"Transport failure during {method} {path.split('?')[0]}") from None
        try:
            with response:
                # All fixtures are tiny; avoid consuming unexpected unbounded data.
                body = response.read(4 * 1024 * 1024 + 1)
                if len(body) > 4 * 1024 * 1024:
                    raise SmokeFailure("Unexpected response larger than 4 MiB")
                return Response(response.status, response.headers, body)
        except (OSError, ValueError, http.client.HTTPException):
            raise SmokeFailure(f"Could not read response to {method} {path.split('?')[0]}") from None


def timestamp_ms(value) -> int:
    if not isinstance(value, str):
        raise SmokeFailure("Missing RFC3339 timestamp")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError("timestamp has no timezone")
        return (parsed - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(milliseconds=1)
    except ValueError:
        raise SmokeFailure("Invalid RFC3339 timestamp") from None


def multipart(filename: str, mime: str, content: bytes):
    boundary = "PureBoardSmoke" + uuid.uuid4().hex
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: {mime}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("ascii")
    body = head + content + tail
    return body, {"Content-Type": f"multipart/form-data; boundary={boundary}"}


class SmokeSuite:
    def __init__(self, url: str, password: str, max_file_bytes: int | None, tls_context: ssl.SSLContext):
        self.client = Client(url, tls_context)
        self.peer = Client(url, tls_context)
        self.anonymous = Client(url, tls_context)
        self.password = password
        self.max_file_bytes = max_file_bytes
        self.prefix = "SMOKE-" + uuid.uuid4().hex[:16]
        self.csrf = ""
        self.peer_csrf = ""
        self.authenticated = False
        self.peer_authenticated = False
        self.attempted_creation = False
        self.created: set[str] = set()
        self.checks = 0
        self.retention_days = 0

    def check(self, condition: bool, label: str):
        if not condition:
            raise SmokeFailure(label)
        self.checks += 1

    def status(self, response: Response, expected: int, label: str):
        self.check(response.status == expected, f"{label}: expected HTTP {expected}, got {response.status}")

    def mutation(self, method: str, path: str, **kwargs):
        headers = dict(kwargs.pop("headers", {}))
        headers["X-CSRF-Token"] = self.csrf
        return self.client.request(method, path, headers=headers, **kwargs)

    def remember(self, response: Response):
        # Remember even incorrectly accepted negative-test creations for cleanup.
        try:
            item = response.json()
        except SmokeFailure:
            return None
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            self.created.add(item["id"])
            return item
        return None

    def item_from(self, response: Response, label: str):
        item = self.remember(response)
        self.status(response, 201, label)
        self.check(item is not None, f"{label}: missing item ID")
        self.check(item["name"].startswith(self.prefix), f"{label}: fixture name was not preserved")
        return item

    def list_items(self, **query):
        query.setdefault("q", self.prefix)
        query.setdefault("limit", 60)
        response = self.client.request("GET", "/api/items?" + urllib.parse.urlencode(query))
        self.status(response, 200, "List items")
        result = response.json()
        self.check(isinstance(result.get("items"), list), "List response must contain items")
        return result

    def current(self, item):
        result = self.list_items()
        found = next((entry for entry in result["items"] if entry["id"] == item["id"]), None)
        self.check(found is not None, "Created fixture is missing from the list")
        return found

    def check_expiry(self, item, label):
        if item["pinned"] or self.retention_days == 0:
            self.check(item.get("expires_at") is None, f"{label}: expiry must be null")
        else:
            elapsed = timestamp_ms(item.get("expires_at")) - timestamp_ms(item.get("last_used_at"))
            self.check(
                abs(elapsed - self.retention_days * 86400000) <= 1,
                f"{label}: expiry must be based on last use and the configured retention",
            )

    def upload(self, suffix, mime, content, *, unsafe_path=False, pinned=False):
        name = f"{self.prefix}-{suffix}"
        filename = "../../" + name if unsafe_path else name
        body, headers = multipart(filename, mime, content)
        self.attempted_creation = True
        response = self.mutation(
            "POST", "/api/files?pinned=" + str(pinned).lower(), data=body, headers=headers
        )
        item = self.item_from(response, f"Upload {suffix}")
        self.check(item["name"] == name, f"Upload {suffix}: filename must be a safe basename")
        self.check(item["size"] == len(content), f"Upload {suffix}: incorrect stored size")
        self.check(item["pinned"] is pinned, f"Upload {suffix}: incorrect pin state")
        self.check_expiry(item, f"Upload {suffix}")
        return item

    def run(self):
        self.status(self.anonymous.request("GET", "/healthz"), 200, "Public readiness")
        response = self.anonymous.request("GET", "/api/session")
        self.status(response, 200, "Anonymous session")
        self.check(response.json().get("authenticated") is False, "Anonymous session must be unauthenticated")
        for path in ("/api/items", "/api/items/missing/preview", "/api/items/missing/download"):
            self.status(self.anonymous.request("GET", path), 401, "Anonymous resource rejection")

        response = self.client.request("POST", "/api/login", payload={"password": self.password})
        self.status(response, 200, "Login")
        login = response.json()
        self.check(login.get("authenticated") is True, "Login must authenticate")
        self.csrf = login.get("csrf_token", "")
        self.check(isinstance(self.csrf, str) and bool(self.csrf), "Login must provide a CSRF token")
        self.authenticated = True
        self.check(bool(list(self.client.cookies)), "Login must set a session cookie")
        self.check(
            any("httponly" in value.lower() for value in response.headers.get_all("Set-Cookie", [])),
            "Session cookie must be HttpOnly",
        )
        if self.client.base.startswith("https://"):
            self.check(all(cookie.secure for cookie in self.client.cookies), "HTTPS sessions must use Secure cookies")
        response = self.client.request("GET", "/api/session")
        self.status(response, 200, "Authenticated session")
        session = response.json()
        self.check(session.get("authenticated") is True, "Session cookie must authenticate requests")
        self.check(session.get("csrf_token") == self.csrf, "Session must return the current CSRF token")

        response = self.peer.request("POST", "/api/login", payload={"password": self.password})
        self.status(response, 200, "Independent device B login")
        peer_login = response.json()
        self.check(peer_login.get("authenticated") is True, "Device B must authenticate independently")
        self.peer_csrf = peer_login.get("csrf_token", "")
        self.check(isinstance(self.peer_csrf, str) and bool(self.peer_csrf), "Device B must receive a CSRF token")
        self.peer_authenticated = True
        self.check(bool(list(self.peer.cookies)), "Device B must have its own session cookie jar")

        response = self.client.request("GET", "/api/settings")
        self.status(response, 200, "Read settings")
        self.retention_days = response.json().get("retention_days")
        self.check(
            type(self.retention_days) is int and 0 <= self.retention_days <= 3650,
            "Retention setting must be an integer in the documented range",
        )

        for headers, label in (
            ({}, "Missing CSRF token"),
            ({"X-CSRF-Token": "intentionally-invalid-smoke-token"}, "Invalid CSRF token"),
            ({"X-CSRF-Token": self.csrf, "Origin": "https://smoke.invalid"}, "Cross-origin mutation"),
        ):
            self.attempted_creation = True
            response = self.client.request(
                "POST", "/api/texts", headers=headers,
                payload={"name": f"{self.prefix}-rejected", "text": f"{self.prefix} rejected creation"},
            )
            self.remember(response)
            self.status(response, 403, label)

        text = f"{self.prefix} clipboard-marker\n纯文本 <b>must stay literal</b> & Unicode ✓"
        response = self.mutation(
            "POST", "/api/texts", payload={"name": f"{self.prefix}-text", "text": text, "pinned": False}
        )
        item = self.item_from(response, "Create text")
        self.check(item.get("type") == "text" and item.get("text") == text, "Text must round-trip unchanged")
        self.check(item.get("size") == len(text.encode("utf-8")), "Text size must count UTF-8 bytes")
        self.check_expiry(item, "New text")
        search = self.list_items(q=self.prefix + " clipboard-marker", type="text")
        self.check(search.get("total") == 1, "Search must match text contents")
        self.check(search["items"][0]["id"] == item["id"], "Search must return the matching text")
        response = self.peer.request(
            "GET", "/api/items?" + urllib.parse.urlencode({"q": self.prefix + " clipboard-marker", "type": "text"})
        )
        self.status(response, 200, "Device B searches text created on device A")
        peer_items = response.json().get("items", [])
        self.check(len(peer_items) == 1 and peer_items[0].get("id") == item["id"], "Device B must find device A's text")
        self.check(peer_items[0].get("text") == text, "Device B must receive device A's exact text")
        current = self.current(item)
        self.check(
            timestamp_ms(current["last_used_at"]) == timestamp_ms(item["last_used_at"]),
            "Listing must not refresh last use",
        )

        # Allow services that serialize RFC3339 timestamps at second precision.
        time.sleep(1.05)
        response = self.mutation("POST", f"/api/items/{item['id']}/use")
        self.status(response, 200, "Record successful text copy")
        used = response.json()
        self.check(timestamp_ms(used["last_used_at"]) > timestamp_ms(current["last_used_at"]), "Copy-use must refresh retention")
        self.check_expiry(used, "Copied text")
        response = self.mutation("PATCH", f"/api/items/{item['id']}", payload={"pinned": True})
        self.status(response, 200, "Pin text")
        pinned = response.json()
        self.check(pinned.get("pinned") is True, "Pin state must be true")
        self.check_expiry(pinned, "Pinned text")
        self.check(any(entry["id"] == item["id"] for entry in self.list_items(type="pinned")["items"]), "Pinned filter must contain pinned text")
        time.sleep(1.05)
        response = self.mutation("PATCH", f"/api/items/{item['id']}", payload={"pinned": False})
        self.status(response, 200, "Unpin text")
        unpinned = response.json()
        self.check(unpinned.get("pinned") is False, "Unpin state must be false")
        self.check(timestamp_ms(unpinned["last_used_at"]) > timestamp_ms(pinned["last_used_at"]), "Unpin must start a new retention period")
        self.check_expiry(unpinned, "Unpinned text")

        payload = b"SMOKE file content: 0123456789\n"
        uploaded = self.upload("payload.txt", "text/plain", payload, unsafe_path=True)
        for endpoint in ("preview", "download"):
            self.status(self.anonymous.request("GET", f"/api/items/{uploaded['id']}/{endpoint}"), 401, "Existing file must require authentication")
        before = self.current(uploaded)
        response = self.client.request("HEAD", f"/api/items/{uploaded['id']}/download")
        self.status(response, 200, "HEAD download")
        after = self.current(uploaded)
        self.check(timestamp_ms(after["last_used_at"]) == timestamp_ms(before["last_used_at"]), "HEAD must not refresh retention")
        time.sleep(1.05)
        response = self.client.request("GET", f"/api/items/{uploaded['id']}/download")
        self.status(response, 200, "Download")
        self.check(response.body == payload, "Downloaded bytes must match the uploaded file")
        self.check(response.headers.get("Content-Disposition", "").lower().startswith("attachment"), "Download must use attachment disposition")
        after = self.current(uploaded)
        self.check(timestamp_ms(after["last_used_at"]) > timestamp_ms(before["last_used_at"]), "Download must refresh retention")
        response = self.client.request("GET", f"/api/items/{uploaded['id']}/download", headers={"Range": "bytes=2-7"})
        self.status(response, 206, "Range download")
        self.check(response.body == payload[2:8], "Range must return only requested bytes")
        self.check(response.headers.get("Content-Range") == f"bytes 2-7/{len(payload)}", "Range must declare the correct byte interval")

        response = self.peer.request("GET", "/api/items?" + urllib.parse.urlencode({"q": uploaded["name"]}))
        self.status(response, 200, "Device B searches file uploaded on device A")
        self.check(
            any(entry.get("id") == uploaded["id"] for entry in response.json().get("items", [])),
            "Device B must find the file uploaded on device A",
        )
        response = self.peer.request("GET", f"/api/items/{uploaded['id']}/download")
        self.status(response, 200, "Device B downloads device A's uploaded file")
        self.check(response.body == payload, "Cross-device downloaded bytes must match device A's upload")

        png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==")
        image = self.upload("pixel.png", "image/png", png, pinned=True)
        self.check(image.get("type") == "image", "Safe PNG must be an image")
        before = self.current(image)
        self.status(self.anonymous.request("GET", f"/api/items/{image['id']}/preview"), 401, "Image preview must require authentication")
        response = self.client.request("GET", f"/api/items/{image['id']}/preview")
        self.status(response, 200, "PNG preview")
        self.check(response.headers.get_content_type() == "image/png", "PNG preview must have the correct content type")
        self.check(response.body == png, "PNG preview must preserve the stored image")
        after = self.current(image)
        self.check(timestamp_ms(after["last_used_at"]) == timestamp_ms(before["last_used_at"]), "Thumbnail preview must not refresh retention")

        for suffix, mime, content in (
            ("page.html", "text/html", b"<!doctype html><title>SMOKE</title><p>attachment only</p>"),
            ("drawing.svg", "image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg"><text x="0" y="10">SMOKE</text></svg>'),
        ):
            unsafe = self.upload(suffix, mime, content)
            self.check(unsafe.get("type") != "image", f"{suffix} must not be a previewable image")
            self.status(self.client.request("GET", f"/api/items/{unsafe['id']}/preview"), 415, f"Reject inline preview for {suffix}")
            response = self.client.request("GET", f"/api/items/{unsafe['id']}/download")
            self.status(response, 200, f"Attachment download for {suffix}")
            self.check(response.body == content, f"{suffix} bytes must remain unchanged")
            self.check(response.headers.get("Content-Disposition", "").lower().startswith("attachment"), f"{suffix} must download as an attachment")
            self.check(response.headers.get("X-Content-Type-Options", "").lower() == "nosniff", f"{suffix} download must disable MIME sniffing")

        long_text = self.prefix + " long-text\n" + "跨设备内容完整性。" * 40 + "\nEND"
        response = self.mutation(
            "POST", "/api/texts", payload={"name": f"{self.prefix}-long-text", "text": long_text}
        )
        long_item = self.item_from(response, "Create long Unicode text")
        summary = self.current(long_item)
        self.check(summary.get("text_truncated") is True, "Long text list entry must indicate truncation")
        self.check(
            isinstance(summary.get("text"), str) and 0 < len(summary["text"]) <= 280,
            "List text preview must be bounded to 280 Unicode characters",
        )
        self.check(long_text.startswith(summary["text"]), "List preview must preserve the start of the original text")
        self.status(self.anonymous.request("GET", f"/api/items/{long_item['id']}"), 401, "Full item detail must require authentication")
        response = self.client.request("GET", f"/api/items/{long_item['id']}")
        self.status(response, 200, "Fetch full long text detail")
        self.check(response.json().get("text") == long_text, "Detail must return the complete original text")
        after_detail = self.current(long_item)
        self.check(
            timestamp_ms(after_detail["last_used_at"]) == timestamp_ms(summary["last_used_at"]),
            "Reading text detail must not refresh retention",
        )
        response = self.peer.request("GET", f"/api/items/{long_item['id']}")
        self.status(response, 200, "Device B fetches full long text")
        self.check(response.json().get("text") == long_text, "Device B must receive complete long text")
        response = self.peer.request("GET", f"/api/items/{long_item['id']}/download")
        self.status(response, 200, "Device B downloads long Unicode text")
        self.check(response.body == long_text.encode("utf-8"), "Cross-device text download must contain every UTF-8 byte")

        if self.max_file_bytes is not None:
            self.check_upload_limit()

        response = self.mutation("DELETE", f"/api/items/{uploaded['id']}")
        self.status(response, 204, "Delete an uploaded file")
        self.created.discard(uploaded["id"])
        self.status(self.client.request("GET", f"/api/items/{uploaded['id']}/download"), 404, "Deleted file must no longer download")
        remaining = self.list_items()
        self.check(all(entry["id"] != uploaded["id"] for entry in remaining["items"]), "Deleted file must disappear from the list")

    def check_upload_limit(self):
        metadata = self.list_items()
        self.check(metadata.get("max_file_bytes") == self.max_file_bytes, "--max-file-bytes must match the server configuration")
        boundary = "PureBoardSmoke" + uuid.uuid4().hex
        head = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{self.prefix}-over-limit.bin"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("ascii")
        tail = f"\r\n--{boundary}--\r\n".encode("ascii")

        def body():
            yield head
            remaining = self.max_file_bytes + 1
            block = b"x" * 65536
            while remaining:
                amount = min(len(block), remaining)
                yield block[:amount]
                remaining -= amount
            yield tail

        self.attempted_creation = True
        response = self.mutation(
            "POST", "/api/files", data=body(),
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Content-Length": str(len(head) + self.max_file_bytes + 1 + len(tail)),
            },
        )
        self.remember(response)
        self.status(response, 413, "Reject oversized file")
        after = self.list_items()
        self.check(after.get("total") == metadata.get("total"), "Rejected upload must not publish an item")

    def cleanup(self) -> list[str]:
        errors = []
        if not self.attempted_creation:
            return errors
        # Rediscover our unique fixtures if a malformed creation response hid its ID.
        try:
            response = self.client.request("GET", "/api/session")
            session = response.json() if response.status == 200 else {}
            if not session.get("authenticated"):
                response = self.client.request("POST", "/api/login", payload={"password": self.password})
                if response.status != 200:
                    return ["Could not authenticate to clean up this run's SMOKE items"]
                session = response.json()
            self.csrf = session.get("csrf_token", self.csrf)
            self.authenticated = True
            response = self.client.request("GET", "/api/items?" + urllib.parse.urlencode({"q": self.prefix, "limit": 60}))
            if response.status == 200:
                for item in response.json().get("items", []):
                    if isinstance(item.get("name"), str) and item["name"].startswith(self.prefix):
                        self.created.add(item["id"])
            else:
                errors.append("Could not rediscover this run's SMOKE fixtures")
            for item_id in list(self.created):
                for attempt in range(3):
                    response = self.mutation("DELETE", f"/api/items/{item_id}")
                    if response.status != 409:
                        break
                    time.sleep(0.2)
                if response.status in (204, 404):
                    self.created.discard(item_id)
                else:
                    errors.append("Could not remove a SMOKE fixture")
            response = self.client.request("GET", "/api/items?" + urllib.parse.urlencode({"q": self.prefix, "limit": 60}))
            if response.status != 200 or any(
                isinstance(item.get("name"), str) and item["name"].startswith(self.prefix)
                for item in response.json().get("items", [])
            ):
                errors.append("SMOKE fixture cleanup could not be verified")
        except (SmokeFailure, KeyError, TypeError, AttributeError, ValueError):
            errors.append("Cleanup could not complete; inspect items with this run's SMOKE prefix")
        return errors

    def logout_checks(self):
        failures = []
        if self.authenticated:
            try:
                # Retain A's old cookie to check server-side revocation, not just clearing.
                old_cookie = "; ".join(f"{cookie.name}={cookie.value}" for cookie in self.client.cookies)
                response = self.mutation("POST", "/api/logout")
                self.status(response, 204, "Device A logout")
                self.authenticated = False
                response = self.client.request("GET", "/api/session")
                self.status(response, 200, "Device A session after logout")
                self.check(response.json().get("authenticated") is False, "Logout must clear device A authentication")
                self.status(self.client.request("GET", "/api/items"), 401, "Logged-out device A must be rejected")
                replay = Client(self.client.base, self.client.tls_context)
                self.status(replay.request("GET", "/api/items", headers={"Cookie": old_cookie}), 401, "Logout must invalidate device A's old server session")
            except SmokeFailure as error:
                failures.append(str(error))
        if self.peer_authenticated:
            try:
                response = self.peer.request("GET", "/api/session")
                self.status(response, 200, "Device B session after device A logout")
                self.check(response.json().get("authenticated") is True, "Device A logout must not revoke device B")
                self.status(self.peer.request("GET", "/api/items"), 200, "Device B remains able to read after device A logout")
            except SmokeFailure as error:
                failures.append(str(error))
            finally:
                try:
                    response = self.peer.request("POST", "/api/logout", headers={"X-CSRF-Token": self.peer_csrf})
                    self.status(response, 204, "Device B logout")
                    self.peer_authenticated = False
                    self.status(self.peer.request("GET", "/api/items"), 401, "Logged-out device B must be rejected")
                except SmokeFailure as error:
                    failures.append(str(error))
        if failures:
            raise SmokeFailure("; ".join(failures))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default="http://127.0.0.1:8080", help="Server origin (default: %(default)s)")
    parser.add_argument("--max-file-bytes", type=int, help="Optional exact server upload limit, for a low-limit test instance")
    parser.add_argument("--ca-file", help="PEM CA certificate used to verify a local HTTPS test server")
    args = parser.parse_args()
    url = args.url.rstrip("/")
    try:
        parsed = urllib.parse.urlsplit(url)
        _ = parsed.port
    except ValueError:
        parser.error("--url must be a valid HTTP(S) origin")
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        parser.error("--url must be an HTTP(S) origin without credentials, path, query, or fragment")
    if args.max_file_bytes is not None and not 128 <= args.max_file_bytes <= 16 * 1024 * 1024:
        parser.error("--max-file-bytes is for dedicated limits from 128 bytes to 16 MiB; upload data is streamed")
    password = os.environ.get("PUREBOARD_SMOKE_PASSWORD")
    if not password:
        parser.error("Set PUREBOARD_SMOKE_PASSWORD in the environment; its value will not be printed")
    try:
        tls_context = ssl.create_default_context(cafile=args.ca_file)
    except (OSError, ssl.SSLError):
        parser.error("Could not load the TLS trust configuration from --ca-file")

    suite = SmokeSuite(url, password, args.max_file_bytes, tls_context)
    failures = []
    try:
        suite.run()
    except SmokeFailure as error:
        failures.append(str(error))
    except (KeyError, TypeError, IndexError, AttributeError, ValueError):
        failures.append("Unexpected API response shape; response omitted")
    except KeyboardInterrupt:
        failures.append("Interrupted; attempting fixture cleanup")
    finally:
        failures.extend(suite.cleanup())
        try:
            suite.logout_checks()
        except SmokeFailure as error:
            failures.append(str(error))
        except (KeyError, TypeError, AttributeError, ValueError):
            failures.append("Unexpected logout response; response omitted")

    if failures:
        print(f"FAIL: {suite.checks} checks passed; fixture prefix: {suite.prefix}", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1
    print(f"PASS: {suite.checks} checks passed; all SMOKE fixtures removed; settings unchanged.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
