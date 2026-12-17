#!/usr/bin/env python3
"""Exercise a disposable local server: smoke, actual scheduled cleanup, restart, quota.

Run after `make build`: python3 scripts/lifecycle.py --binary bin/pureboard
Uses a temporary data directory, loopback only, and an ephemeral shared password.
Never connects to or modifies an existing PureBoard instance.
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request


class Harness:
    def __init__(self, binary: Path, root: Path):
        self.binary, self.root = binary, root
        self.password = secrets.token_urlsafe(24)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("PUREBOARD_")}
        self.env.update({
            "PUREBOARD_PASSWORD": self.password,
            "PUREBOARD_ADDR": f"127.0.0.1:{self.port}",
            "PUREBOARD_DATA_DIR": str(root / "data"),
            "PUREBOARD_CLEANUP_INTERVAL": "1s",
            "PUREBOARD_MAX_FILE_BYTES": "65536",
            "PUREBOARD_MAX_TOTAL_BYTES": "131072",
        })
        self.process = None
        self.log = (root / "server.log").open("w+")
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.csrf = ""
        self.checks = 0

    def start(self):
        self.process = subprocess.Popen([str(self.binary)], env=self.env, stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise AssertionError("Disposable server exited before readiness")
            try:
                if self.request("GET", "/healthz")[0] == 200:
                    return
            except (urllib.error.URLError, ConnectionError):
                pass
            time.sleep(.1)
        raise AssertionError("Disposable server did not become ready")

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)
                raise AssertionError("Graceful server shutdown timed out")

    def request(self, method, path, body=None, headers=None):
        fields = {"Origin": self.base, "X-CSRF-Token": self.csrf}
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            fields["Content-Type"] = "application/json"
        fields.update(headers or {})
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=fields)
        try:
            response = self.opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read()
            if "application/json" in response.headers.get("Content-Type", ""):
                data = json.loads(data)
            return response.status, data

    def login(self):
        status, response = self.request("POST", "/api/login", {"password": self.password})
        assert status == 200, "Login failed"
        self.csrf = response["csrf_token"]

    def check(self, condition, description):
        if not condition:
            raise AssertionError(description)
        self.checks += 1
        print(f"PASS lifecycle: {description}", flush=True)

    def create_text(self, text, pinned=False):
        status, item = self.request("POST", "/api/texts", {"text": text, "pinned": pinned})
        assert status == 201, "Text fixture creation failed"
        return item

    def upload(self, name, data):
        boundary = "PureBoardLifecycle" + secrets.token_hex(8)
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                'Content-Type: application/octet-stream\r\n\r\n').encode() + data + f'\r\n--{boundary}--\r\n'.encode()
        return self.request("POST", "/api/files", body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})

    def age(self, *ids):
        # Deterministic fixtures: advance last-use values in this disposable DB only.
        with sqlite3.connect(self.root / "data" / "app.db", timeout=5) as connection:
            connection.executemany("UPDATE items SET used=? WHERE id=?", [(int((time.time() - 30 * 86400) * 1000), item_id) for item_id in ids])

    def run(self):
        self.start()
        smoke_env = dict(os.environ, PUREBOARD_SMOKE_PASSWORD=self.password)
        subprocess.run([sys.executable, str(Path(__file__).with_name("smoke.py")), "--url", self.base,
                        "--max-file-bytes", "65536"], env=smoke_env, check=True)
        self.login()
        expired = self.create_text("LIFECYCLE expired text")
        keep = self.create_text("LIFECYCLE permanently kept", True)
        status, expired_file = self.upload("expired.bin", b"expired file bytes")
        assert status == 201
        self.age(expired["id"], keep["id"], expired_file["id"])
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if self.request("GET", f'/api/items/{expired["id"]}')[0] == 404 and self.request("GET", f'/api/items/{expired_file["id"]}')[0] == 404:
                break
            time.sleep(.15)
        self.check(self.request("GET", f'/api/items/{expired["id"]}')[0] == 404, "actual scheduler removes idle text")
        self.check(not (self.root / "data" / "files" / expired_file["id"]).exists(), "actual scheduler removes idle file bytes")
        self.check(self.request("GET", f'/api/items/{keep["id"]}')[0] == 200, "scheduler preserves permanently kept content")

        version = self.request("GET", "/api/settings")[1]["version"]
        status, _ = self.request("PUT", "/api/settings", {"retention_days": 0, "version": version})
        self.check(status == 200, "save retention of 0 days")
        disabled = self.create_text("LIFECYCLE cleanup disabled")
        self.age(disabled["id"])
        time.sleep(2.2)
        self.check(self.request("GET", f'/api/items/{disabled["id"]}')[0] == 200, "zero retention disables scheduled deletion")
        data = b"LIFECYCLE persisted attachment\n" * 100
        status, file = self.upload("persistent.bin", data)
        assert status == 201
        self.stop()
        self.start()
        self.check(self.request("GET", "/api/items")[0] == 401, "restart invalidates old sessions")
        self.login()
        self.check(self.request("GET", "/api/settings")[1]["retention_days"] == 0, "retention settings survive restart")
        self.check(self.request("GET", f'/api/items/{keep["id"]}')[1]["pinned"], "text and permanent flag survive restart")
        self.check(self.request("GET", f'/api/items/{file["id"]}/download')[1] == data, "attachment survives restart byte-for-byte")
        version = self.request("GET", "/api/settings")[1]["version"]
        status, _ = self.request("PUT", "/api/settings", {"retention_days": 7, "version": version})
        self.check(status == 200, "save retention of 7 days")
        status, unpinned = self.request("PATCH", f'/api/items/{keep["id"]}', {"pinned": False})
        self.check(status == 200 and unpinned["expires_at"] is not None, "unpin restarts retention after settings restore")
        time.sleep(1.2)
        self.check(self.request("GET", f'/api/items/{keep["id"]}')[0] == 200, "freshly unpinned old content is preserved")

        self.check(self.upload("quota-a.bin", b"a" * 48000)[0] == 201, "first quota fixture is accepted")
        self.check(self.upload("quota-b.bin", b"b" * 48000)[0] == 201, "second quota fixture is accepted")
        self.check(self.upload("quota-c.bin", b"c" * 48000)[0] == 507, "server enforces total storage capacity")
        self.check(not list((self.root / "data" / "tmp").iterdir()), "rejected uploads leave no temporary files")
        print(f"PASS: {self.checks} lifecycle checks plus HTTP smoke suite", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=Path("bin/pureboard"))
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file():
        parser.error("Build the server first with make build")
    with tempfile.TemporaryDirectory(prefix="pureboard-lifecycle-") as directory:
        harness = Harness(binary, Path(directory))
        try:
            harness.run()
        finally:
            harness.stop()
            harness.log.close()


if __name__ == "__main__":
    main()
