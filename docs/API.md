# PureBoard API contract

Single shared space. All `/api/*` except login and session require an authenticated session. JSON errors use `{ "error": "human readable message" }`. Times are UTC RFC3339 strings; sizes are bytes. The UI and API are served from the same origin.

## Authentication

- `GET /api/session`: `{authenticated:false}` or `{authenticated:true,csrf_token:string}`.
- `POST /api/login`: JSON `{password:string}` → `{authenticated:true,csrf_token:string}` and HttpOnly session cookie.
- `POST /api/logout`: invalidates the session, clears cookie; 204.
- All authenticated mutations include `X-CSRF-Token`. Login requires JSON and validates Origin. Session expires after configurable duration; restart revokes sessions.

### Password failures and IP bans

Consecutive incorrect passwords accumulate per canonical client IP. The fifth failure blocks login for 3 minutes; the tenth bans the IP for 48 hours; the fifteenth bans it for 30 days. Expiry does not reset the count. A successful login after expiry deletes that IP's history; other IPs are unaffected. Requests during a restriction do not count, extend the deadline, or allow a correct password to bypass it. The counter saturates at 15, so another incorrect password after a 30-day ban starts another 30-day ban. Counts and deadlines persist in SQLite across restarts.

The 3-minute cooldown applies only to login. The 48-hour and 30-day bans also reject protected content/settings requests from existing sessions. Static assets, `/healthz`, session status, and CSRF-validated logout remain available. Requests already admitted before a ban are not interrupted.

An active restriction returns HTTP 429, a `Retry-After` header (remaining whole seconds, rounded up), and:

```json
{
  "error": "密码连续输错已达 5 次，当前 IP 冷却 3 分钟。",
  "retry_after": 180,
  "blocked_until": "2026-11-17T00:03:00Z",
  "failed_attempts": 5
}
```

For an unauthenticated or banned client, `GET /api/session` still returns HTTP 200 with `authenticated:false` and the same restriction fields when active. This allows the login UI to restore the countdown after refresh. An existing session under the 3-minute login-only cooldown remains authenticated.

Malformed JSON, invalid content type/origin, and oversized requests do not count as incorrect passwords. A separate request limiter admits at most 10 login requests per IP and 60 globally per minute, including successful and admitted malformed requests. Its HTTP 429 includes `Retry-After: 60` and `error`, without the durable restriction fields. These rejected requests do not increment the password-failure counter. If the policy store cannot be read or updated, authentication fails closed with HTTP 500 and no session cookie.

## Items

Item: `{id,type,name,text?,text_truncated?,size,mime_type,created_at,last_used_at,pinned,expires_at}`. `type` is `text`, `image`, or `file`. `expires_at` is null for pinned items or when retention is disabled. File URLs are relative `/api/items/{id}/preview` and `/api/items/{id}/download`.

- `GET /api/items?type=all|text|image|file|pinned&q=&sort=newest|oldest|name|size&limit=60&offset=0`: `{items,total,counts:{all,text,image,file,pinned},used_bytes,max_total_bytes,max_file_bytes}`. Counts and storage are space-wide; total reflects the query. Stable ETag supports If-None-Match → 304; the frontend caches only in memory. List/thumbnail requests never extend retention. Text in list responses is limited to 280 Unicode characters; text_truncated=true signals that the full content must be loaded before copy or detailed viewing.
- `GET /api/items/{id}`: full item including complete text, authenticated, without refreshing last use.
- `POST /api/texts`: JSON `{text,name?,pinned?:boolean}` → item (201). Text max 1 MiB, optional name max 255 Unicode characters. Default title derives from first nonempty line.
- `POST /api/files?pinned=true|false`: multipart form containing one `file` field → item (201). Stream to temporary storage, validate size/quota, publish only after successful completion. Multiple file selection uses separate requests and upload progress.
- `PATCH /api/items/{id}`: JSON `{pinned:boolean}` → updated item. Unpin starts a new retention period from now.
- `DELETE /api/items/{id}`: 204. Concurrent active download can return 409.
- `POST /api/items/{id}/use`: refresh last-used time → updated item. Used after successful text copy or opening full-size image. Text detail inspection is not a use event.
- `GET /api/items/{id}/preview`: authenticated safe raster image only, no retention refresh. Non-image returns 415. No inline rendering of uploaded SVG or HTML.
- `GET /api/items/{id}/download`: authenticated attachment, refresh last use on valid GET, streaming with Range support. HEAD does not refresh. Text may be downloaded as `.txt`.

## Settings / readiness

- `GET /api/settings`: `{retention_days:7}`.
- `PUT /api/settings`: JSON `{retention_days:integer 0..3650}` → settings. Persisted across restart. Zero disables expiry. Every logged-in device has equal settings permissions.
- `GET /healthz`: unauthenticated readiness, no private information.

## Deployment configuration

Use `PUREBOARD_` environment prefix: `ADDR` (default `:8080`), `DATA_DIR` (`./data`), `PASSWORD` or `PASSWORD_FILE` (required, 12–72 UTF-8 bytes), `RETENTION_DAYS` (initial default 7; DB settings take precedence thereafter), `MAX_FILE_BYTES` (1073741824), `MAX_TOTAL_BYTES` (10737418240), `SESSION_TTL` (`168h`), `CLEANUP_INTERVAL` (`1h`), `SECURE_COOKIE` (`false`), `PUBLIC_URL` (optional exact external origin), `TRUSTED_PROXIES` (optional comma-separated proxy IPs/CIDRs). HTTPS deployment sets SECURE_COOKIE=true and PUBLIC_URL=https://your-domain. Request Host/origin checking uses PUBLIC_URL when configured.

By default, the connection peer determines the client IP and forwarding headers are ignored. Only explicitly trusted peers may supply `X-Forwarded-For`: walk right-to-left through trusted hops and use the first untrusted address, ignoring any prefix supplied by that client. Reached malformed addresses or chains exceeding 4096 characters/32 hops return HTTP 400. IPv4-mapped IPv6 is normalized to IPv4. The bundled HTTPS Compose stack uses fixed proxy/app addresses and trusts only Caddy; custom proxies must configure their actual peer addresses and sanitize or append the real source IP to `X-Forwarded-For`.

Core invariants: all resources authenticated; session/CSRF secrets never logged; filename never used as storage path; escaped text; cleanup skips pinned and in-use items and rechecks expiry; cancelled uploads and abandoned temporary files are removed; configured quota includes concurrent uploads; DB and files persist in one data volume; one application instance on local disk.
