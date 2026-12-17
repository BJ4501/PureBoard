package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func testConfig(t *testing.T) Config {
	t.Helper()
	return Config{Addr: ":8080", DataDir: t.TempDir(), Password: "test-password-123", RetentionDays: 7, MaxFileBytes: 1 << 20, MaxTotalBytes: 4 << 20, SessionTTL: time.Hour, CleanupInterval: time.Hour}
}
func testServer(t *testing.T, c Config) *Server {
	t.Helper()
	s, e := New(c, fstest.MapFS{"index.html": {Data: []byte("<!doctype html><title>PureBoard</title>")}})
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.Close() })
	return s
}
func request(s *Server, method, url, body string, cookie *http.Cookie, csrf string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, url, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:4567"
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		r.AddCookie(cookie)
	}
	if csrf != "" {
		r.Header.Set("X-CSRF-Token", csrf)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}
func login(t *testing.T, s *Server) (*http.Cookie, string) {
	t.Helper()
	w := request(s, "POST", "/api/login", `{"password":"test-password-123"}`, nil, "")
	if w.Code != 200 {
		t.Fatalf("login %d %s", w.Code, w.Body)
	}
	var data struct {
		CSRF string `json:"csrf_token"`
	}
	json.Unmarshal(w.Body.Bytes(), &data)
	if data.CSRF == "" {
		t.Fatal("missing CSRF")
	}
	return w.Result().Cookies()[0], data.CSRF
}
func decodedItem(t *testing.T, w *httptest.ResponseRecorder) Item {
	t.Helper()
	if w.Code != 200 && w.Code != 201 {
		t.Fatalf("unexpected response %d: %s", w.Code, w.Body)
	}
	var i Item
	if e := json.Unmarshal(w.Body.Bytes(), &i); e != nil {
		t.Fatal(e)
	}
	return i
}
func uploadRequest(t *testing.T, s *Server, cookie *http.Cookie, csrf, name string, content []byte) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, e := writer.CreateFormFile("file", name)
	if e != nil {
		t.Fatal(e)
	}
	part.Write(content)
	writer.Close()
	r := httptest.NewRequest("POST", "/api/files", &body)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	r.Header.Set("X-CSRF-Token", csrf)
	r.AddCookie(cookie)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func TestAuthenticationAndCSRF(t *testing.T) {
	s := testServer(t, testConfig(t))
	for _, url := range []string{"/api/items", "/api/settings", "/api/items/secret/preview", "/api/items/secret/download", "/api/unknown"} {
		w := request(s, "GET", url, "", nil, "")
		if w.Code != 401 {
			t.Errorf("%s unauthenticated status %d", url, w.Code)
		}
	}
	if w := request(s, "POST", "/api/login", `{"password":"incorrect"}`, nil, ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	cookie, csrf := login(t, s)
	if !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" {
		t.Fatal("unsafe cookie", cookie)
	}
	if w := request(s, "POST", "/api/texts", `{"text":"hi"}`, cookie, ""); w.Code != 403 {
		t.Fatal("missing CSRF accepted", w.Code)
	}
	r := httptest.NewRequest("POST", "/api/texts", strings.NewReader(`{"text":"hi"}`))
	r.AddCookie(cookie)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-CSRF-Token", csrf)
	r.Header.Set("Origin", "https://evil.example")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("cross origin accepted", w.Code)
	}
	item := decodedItem(t, request(s, "POST", "/api/texts", `{"text":"hello"}`, cookie, csrf))
	if item.Type != "text" {
		t.Fatal(item)
	}
	if w = request(s, "POST", "/api/logout", "", cookie, csrf); w.Code != 204 {
		t.Fatal(w.Code)
	}
	if w = request(s, "GET", "/api/items", "", cookie, ""); w.Code != 401 {
		t.Fatal("logout did not revoke session")
	}
}

func TestOriginAndLoginRateLimit(t *testing.T) {
	c := testConfig(t)
	c.PublicURL = "https://board.example"
	c.SecureCookie = true
	s := testServer(t, c)
	r := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"test-password-123"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "https://attacker.example")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	cookie, _ := login(t, s)
	if !cookie.Secure {
		t.Fatal("secure cookie missing")
	}
	for i := 0; i < 10; i++ {
		w = request(s, "POST", "/api/login", `{"password":"wrong"}`, nil, "")
	}
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("rate limit %d", w.Code)
	}
}

func TestStreamingUploadDownloadRangeAndSafety(t *testing.T) {
	s := testServer(t, testConfig(t))
	cookie, csrf := login(t, s)
	item := decodedItem(t, uploadRequest(t, s, cookie, csrf, "../../unsafe.html", []byte("<script>danger()</script>")))
	if item.Name != "unsafe.html" || item.Type != "file" {
		t.Fatalf("unsafe classification %#v", item)
	}
	if _, e := os.Stat(filepath.Join(s.config.DataDir, "files", item.ID)); e != nil {
		t.Fatal(e)
	}
	if w := request(s, "GET", "/api/items/"+item.ID+"/preview", "", cookie, ""); w.Code != 415 {
		t.Fatal("HTML preview accepted", w.Code)
	}
	old := time.Now().Add(-time.Hour).UTC()
	s.Store.mu.Lock()
	s.Store.db.Exec("UPDATE items SET used=? WHERE id=?", old.UnixMilli(), item.ID)
	s.Store.mu.Unlock()
	r := httptest.NewRequest("GET", "/api/items/"+item.ID+"/download", nil)
	r.AddCookie(cookie)
	r.Header.Set("Range", "bytes=0-7")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 206 || w.Body.String() != "<script>" {
		t.Fatalf("range: %d %q", w.Code, w.Body.String())
	}
	if !strings.HasPrefix(w.Header().Get("Content-Disposition"), "attachment;") || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("unsafe download headers")
	}
	used, _ := s.Store.Get(item.ID)
	if !used.LastUsedAt.After(old) {
		t.Fatal("download did not refresh use")
	}
	for _, method := range []string{"HEAD", "GET"} {
		r = httptest.NewRequest(method, "/api/items/"+item.ID+"/download", nil)
		r.AddCookie(cookie)
		if method == "GET" {
			r.Header.Set("Range", "bytes=9999-")
		}
		w = httptest.NewRecorder()
		s.ServeHTTP(w, r)
		next, _ := s.Store.Get(item.ID)
		if !used.LastUsedAt.Equal(next.LastUsedAt) {
			t.Fatal("HEAD/invalid Range refreshed expiry")
		}
		if method == "GET" && w.Code != 416 {
			t.Fatal(w.Code)
		}
	}
	stored, _ := os.ReadFile(filepath.Join(s.config.DataDir, "files", item.ID))
	if !bytes.Equal(stored, []byte("<script>danger()</script>")) {
		t.Fatal("file altered")
	}
}

func TestRasterPreviewDoesNotExtendRetention(t *testing.T) {
	s := testServer(t, testConfig(t))
	cookie, csrf := login(t, s)
	var pngBytes bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	png.Encode(&pngBytes, img)
	item := decodedItem(t, uploadRequest(t, s, cookie, csrf, "picture.png", pngBytes.Bytes()))
	if item.Type != "image" {
		t.Fatal(item.Type)
	}
	w := request(s, "GET", "/api/items/"+item.ID+"/preview", "", cookie, "")
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), pngBytes.Bytes()) {
		t.Fatal("invalid preview", w.Code)
	}
	next, _ := s.Store.Get(item.ID)
	if !item.LastUsedAt.Equal(next.LastUsedAt) {
		t.Fatal("thumbnail touched expiry")
	}
	s.Store.mu.Lock()
	s.Store.db.Exec("UPDATE items SET used=? WHERE id=?", time.Now().Add(-time.Hour).UnixMilli(), item.ID)
	s.Store.mu.Unlock()
	updated := decodedItem(t, request(s, "POST", "/api/items/"+item.ID+"/use", "", cookie, csrf))
	if !updated.LastUsedAt.After(next.LastUsedAt.Add(-time.Minute)) {
		t.Fatal("explicit use failed")
	}
	svg := decodedItem(t, uploadRequest(t, s, cookie, csrf, "image.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>oops()</script></svg>`)))
	if svg.Type != "file" {
		t.Fatal("SVG inline classified")
	}
}

func TestUploadLimitsAndIncompleteUploadCleanup(t *testing.T) {
	c := testConfig(t)
	c.MaxFileBytes = 1024
	c.MaxTotalBytes = 2048
	s := testServer(t, c)
	cookie, csrf := login(t, s)
	w := uploadRequest(t, s, cookie, csrf, "big.bin", bytes.Repeat([]byte("x"), 1025))
	if w.Code != 413 {
		t.Fatalf("size status %d %s", w.Code, w.Body)
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "incomplete.bin")
	part.Write([]byte("partial"))
	r := httptest.NewRequest("POST", "/api/files", &body)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	r.Header.Set("X-CSRF-Token", csrf)
	r.AddCookie(cookie)
	w = httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("truncated multipart accepted", w.Code)
	}
	files, _ := os.ReadDir(filepath.Join(c.DataDir, "tmp"))
	if len(files) != 0 || s.Store.reserved != 0 {
		t.Fatal("temporary upload leaked", len(files), s.Store.reserved)
	}
	result, err := s.Store.List(ListOptions{Limit: 20})
	if err != nil || result.Total != 0 {
		t.Fatal("partial item published", result, err)
	}
}

func TestConcurrentQuotaReservationAndCancellation(t *testing.T) {
	c := testConfig(t)
	c.MaxFileBytes = 100
	c.MaxTotalBytes = 100
	s := testServer(t, c)
	a, e := s.Store.beginUpload(context.Background(), 100)
	if e != nil {
		t.Fatal(e)
	}
	defer a.abort()
	b, e := s.Store.beginUpload(context.Background(), 100)
	if e != nil {
		t.Fatal(e)
	}
	defer b.abort()
	if _, e = a.Write(bytes.Repeat([]byte("a"), 60)); e != nil {
		t.Fatal(e)
	}
	if _, e = b.Write(bytes.Repeat([]byte("b"), 41)); !errorsIs(e, ErrCapacity) {
		t.Fatalf("concurrent quota accepted: %v", e)
	}
	if _, e = b.Write(bytes.Repeat([]byte("b"), 40)); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Store.AddText("note", "x", false); !errorsIs(e, ErrCapacity) {
		t.Fatal("text ignored upload reservation", e)
	}
	a.abort()
	b.abort()
	if s.Store.reserved != 0 {
		t.Fatal("reservation leaked")
	}
	ctx, cancel := context.WithCancel(context.Background())
	u, e := s.Store.beginUpload(ctx, 100)
	if e != nil {
		t.Fatal(e)
	}
	cancel()
	if _, e = u.Write([]byte("cancelled")); e != context.Canceled {
		t.Fatal("cancelled upload wrote data", e)
	}
	u.abort()
	if s.Store.reserved != 0 {
		t.Fatal("cancel leaked reservation")
	}
}
func errorsIs(err, target error) bool { return err == target }

func TestCleanupPinnedUnpinAndActiveReaders(t *testing.T) {
	s := testServer(t, testConfig(t))
	old := time.Now().UTC().Add(-10 * 24 * time.Hour)
	s.Store.now = func() time.Time { return old }
	expired, e := s.Store.AddText("old", "remove", false)
	if e != nil {
		t.Fatal(e)
	}
	pinned, _ := s.Store.AddText("pinned", "keep", true)
	busy, _ := s.Store.AddText("busy", "reading", false)
	_, _, release, e := s.Store.Acquire(busy.ID, false)
	if e != nil {
		t.Fatal(e)
	}
	clock := time.Now().UTC()
	s.Store.now = func() time.Time { return clock }
	if e = s.Store.Cleanup(context.Background()); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Store.Get(expired.ID); e != ErrNotFound {
		t.Fatal("expired content remains")
	}
	if _, e = s.Store.Get(pinned.ID); e != nil {
		t.Fatal("pinned content deleted", e)
	}
	if _, e = s.Store.Get(busy.ID); e != nil {
		t.Fatal("active reader deleted", e)
	}
	if e = s.Store.Delete(busy.ID); e != ErrBusy {
		t.Fatal("active reader allowed deletion", e)
	}
	release()
	if e = s.Store.Cleanup(context.Background()); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Store.Get(busy.ID); e != ErrNotFound {
		t.Fatal("released expired content remains")
	}
	item, e := s.Store.Pin(pinned.ID, false)
	if e != nil {
		t.Fatal(e)
	}
	if item.ExpiresAt == nil || !item.ExpiresAt.Equal(clock.Add(7*24*time.Hour)) {
		t.Fatal("unpin did not reset clock", item)
	}
	if e = s.Store.Cleanup(context.Background()); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Store.Get(pinned.ID); e != nil {
		t.Fatal("newly unpinned content immediately removed")
	}
}

func TestSettingsPersistenceRecoveryAndSessionRevocation(t *testing.T) {
	c := testConfig(t)
	s, e := New(c, nil)
	if e != nil {
		t.Fatal(e)
	}
	cookie, csrf := login(t, s)
	item := decodedItem(t, uploadRequest(t, s, cookie, csrf, "data.txt", []byte("persist")))
	decodedItem(t, request(s, "POST", "/api/texts", `{"text":"persisted note","pinned":true}`, cookie, csrf))
	get := request(s, "GET", "/api/settings", "", cookie, csrf)
	var initial Settings
	if err := json.Unmarshal(get.Body.Bytes(), &initial); err != nil || initial.Version == "" {
		t.Fatal("missing settings version")
	}
	w := request(s, "PUT", "/api/settings", fmt.Sprintf(`{"retention_days":0,"version":%q}`, initial.Version), cookie, csrf)
	for _, version := range []string{"", initial.Version} {
		conflict := request(s, "PUT", "/api/settings", fmt.Sprintf(`{"retention_days":3,"version":%q}`, version), cookie, csrf)
		var resp struct{ Settings Settings }
		if conflict.Code != 409 || json.Unmarshal(conflict.Body.Bytes(), &resp) != nil || resp.Settings != s.Store.Settings() || resp.Settings.Version == initial.Version || resp.Settings.RetentionDays != 0 {
			t.Fatalf("unexpected settings conflict: %s", conflict.Body.String())
		}
	}
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	s.Close()
	os.WriteFile(filepath.Join(c.DataDir, "files", "orphan"), []byte("abandoned"), 0600)
	os.WriteFile(filepath.Join(c.DataDir, "tmp", "stale"), []byte("unfinished"), 0600)
	reopened, e := New(c, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if reopened.Store.Settings().RetentionDays != 0 {
		t.Fatal("settings lost")
	}
	result, e := reopened.Store.List(ListOptions{Limit: 60})
	if e != nil || result.Total != 2 {
		t.Fatalf("items lost %+v %v", result, e)
	}
	for _, i := range result.Items {
		if i.ExpiresAt != nil {
			t.Fatal("disabled retention still expires")
		}
	}
	data, e := os.ReadFile(filepath.Join(c.DataDir, "files", item.ID))
	if e != nil || string(data) != "persist" {
		t.Fatal("file lost")
	}
	if _, e = os.Stat(filepath.Join(c.DataDir, "files", "orphan")); !os.IsNotExist(e) {
		t.Fatal("orphan remains")
	}
	if _, e = os.Stat(filepath.Join(c.DataDir, "tmp", "stale")); !os.IsNotExist(e) {
		t.Fatal("stale temp remains")
	}
	if w = request(reopened, "GET", "/api/items", "", cookie, ""); w.Code != 401 {
		t.Fatal("restart did not revoke session")
	}
}

func TestListQueryPaginationAndETag(t *testing.T) {
	s := testServer(t, testConfig(t))
	cookie, csrf := login(t, s)
	for _, text := range []string{"hello world", "纯文本 %_", "<script>alert(1)</script>"} {
		body, _ := json.Marshal(map[string]string{"text": text})
		decodedItem(t, request(s, "POST", "/api/texts", string(body), cookie, csrf))
	}
	w := request(s, "GET", "/api/items?limit=2&offset=1&sort=name", "", cookie, "")
	var result ListResult
	if e := json.Unmarshal(w.Body.Bytes(), &result); e != nil {
		t.Fatal(e)
	}
	if result.Total != 3 || len(result.Items) != 2 || result.Counts["text"] != 3 {
		t.Fatal(result)
	}
	w = request(s, "GET", "/api/items?q=%25_", "", cookie, "")
	if e := json.Unmarshal(w.Body.Bytes(), &result); e != nil {
		t.Fatal(e)
	}
	if result.Total != 1 {
		t.Fatal("literal search incorrect", result.Total)
	}
	w = request(s, "GET", "/api/items", "", cookie, "")
	tag := w.Header().Get("ETag")
	if tag == "" {
		t.Fatal("missing ETag")
	}
	r := httptest.NewRequest("GET", "/api/items", nil)
	r.AddCookie(cookie)
	r.Header.Set("If-None-Match", tag)
	w = httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 304 || w.Body.Len() != 0 {
		t.Fatalf("unchanged payload resent: %d %d", w.Code, w.Body.Len())
	}
	decodedItem(t, request(s, "POST", "/api/texts", `{"text":"new item"}`, cookie, csrf))
	w = httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 200 || w.Header().Get("ETag") == tag {
		t.Fatal("changed state incorrectly cached")
	}
}

func TestStaticAndHealth(t *testing.T) {
	s := testServer(t, testConfig(t))
	for _, url := range []string{"/", "/settings"} {
		w := request(s, "GET", url, "", nil, "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), "PureBoard") {
			t.Fatal("SPA unavailable", url, w.Code)
		}
	}
	if w := request(s, "GET", "/missing.js", "", nil, ""); w.Code != 404 {
		t.Fatal("missing asset served SPA")
	}
	w := request(s, "GET", "/healthz", "", nil, "")
	if w.Code != 200 || w.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("health/security headers", w.Code)
	}
}

func TestConfigValidation(t *testing.T) {
	c := testConfig(t)
	if e := c.Validate(); e != nil {
		t.Fatal(e)
	}
	for _, change := range []func(*Config){func(c *Config) { c.Password = "short" }, func(c *Config) { c.Password = strings.Repeat("x", 73) }, func(c *Config) { c.MaxTotalBytes = 1 }, func(c *Config) { c.PublicURL = "https://example.com/path" }, func(c *Config) { c.PublicURL = "http://example.com"; c.SecureCookie = true }, func(c *Config) { c.RetentionDays = -1 }, func(c *Config) { c.CleanupInterval = 0 }} {
		bad := c
		change(&bad)
		if e := bad.Validate(); e == nil {
			t.Fatal("invalid config accepted", bad)
		}
	}
}

func TestInvalidMultipartExtraFiles(t *testing.T) {
	s := testServer(t, testConfig(t))
	cookie, csrf := login(t, s)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, name := range []string{"a.txt", "b.txt"} {
		p, _ := writer.CreateFormFile("file", name)
		io.WriteString(p, "content")
	}
	writer.Close()
	r := httptest.NewRequest("POST", "/api/files", &body)
	r.AddCookie(cookie)
	r.Header.Set("X-CSRF-Token", csrf)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("multiple files accepted", w.Code)
	}
	entries, _ := os.ReadDir(filepath.Join(s.config.DataDir, "tmp"))
	if len(entries) != 0 {
		t.Fatal("multiple-file rejection leaked temp")
	}
}

func TestSingleProcessStorageLock(t *testing.T) {
	c := testConfig(t)
	first, err := OpenStore(c)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := OpenStore(c); err == nil {
		second.Close()
		first.Close()
		t.Fatal("second process acquired live directory")
	}
	if err = first.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := OpenStore(c)
	if err != nil {
		t.Fatal("lock not released", err)
	}
	defer second.Close()
	if _, err = os.Stat(filepath.Join(c.DataDir, ".pureboard.lock")); err != nil {
		t.Fatal("lock inode removed", err)
	}
}

func TestListBoundsTextAndDetailIsComplete(t *testing.T) {
	s := testServer(t, testConfig(t))
	cookie, csrf := login(t, s)
	full := strings.Repeat("文本🙂", 200)
	body, _ := json.Marshal(map[string]string{"text": full})
	item := decodedItem(t, request(s, "POST", "/api/texts", string(body), cookie, csrf))
	w := request(s, "GET", "/api/items", "", cookie, "")
	var list ListResult
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 1 || len([]rune(list.Items[0].Text)) != 280 || !list.Items[0].TextTruncated {
		t.Fatalf("unbounded list: %#v", list.Items)
	}
	detail := decodedItem(t, request(s, "GET", "/api/items/"+item.ID, "", cookie, ""))
	if detail.Text != full || detail.TextTruncated {
		t.Fatal("detail is incomplete")
	}
	if !detail.LastUsedAt.Equal(item.LastUsedAt) {
		t.Fatal("detail inspection changed expiry")
	}
	if w = request(s, "GET", "/api/items/"+item.ID, "", nil, ""); w.Code != 401 {
		t.Fatal("detail bypassed authentication")
	}
}

func TestMissingDatabasePreservesRecoverableFiles(t *testing.T) {
	for _, empty := range []bool{false, true} {
		t.Run(fmt.Sprint(empty), func(t *testing.T) {
			c := testConfig(t)
			os.MkdirAll(filepath.Join(c.DataDir, "files"), 0700)
			filename := filepath.Join(c.DataDir, "files", "recoverable-content")
			if err := os.WriteFile(filename, []byte("still recoverable"), 0600); err != nil {
				t.Fatal(err)
			}
			if empty {
				if err := os.WriteFile(filepath.Join(c.DataDir, "app.db"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if s, err := OpenStore(c); err == nil {
				s.Close()
				t.Fatal("initialized over recoverable files")
			}
			if content, err := os.ReadFile(filename); err != nil || string(content) != "still recoverable" {
				t.Fatal("startup removed recoverable data")
			}
		})
	}
}

func TestCleanupBatchesDoNotSkipRows(t *testing.T) {
	s := testServer(t, testConfig(t))
	old := time.Now().Add(-10 * 24 * time.Hour).UnixMilli()
	tx, err := s.Store.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 405; i++ {
		if _, err = tx.Exec("INSERT INTO items("+columns+") VALUES(?,?,?,?,?,?,?,?,?,?)", fmt.Sprintf("batch-%04d", i), "text", "expired", "body", 4, "text/plain", "", old, old, false); err != nil {
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	s.Store.used = 405 * 4
	_, _, release, err := s.Store.Acquire("batch-0000", false)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err = s.Store.Cleanup(context.Background()); err != nil {
		t.Fatal(err)
	}
	list, err := s.Store.List(ListOptions{Limit: 60})
	if err != nil || list.Total != 1 || list.Items[0].ID != "batch-0000" {
		t.Fatalf("batch skipped rows: %d %v", list.Total, err)
	}
	if s.Store.used != 4 {
		t.Fatal("quota not reclaimed", s.Store.used)
	}
}

func TestRequestBodyDeadlinesReleaseUploads(t *testing.T) {
	s := testServer(t, testConfig(t))
	s.jsonReadTimeout = 100 * time.Millisecond
	s.uploadIdleTimeout = 100 * time.Millisecond
	cookie, csrf := login(t, s)
	live := httptest.NewServer(s)
	defer live.Close()
	addr := strings.TrimPrefix(live.URL, "http://")
	sendPartial := func(route, contentType, prefix string, authenticated bool) int {
		t.Helper()
		conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		headers := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: %s\r\nContent-Length: 100000\r\nConnection: close\r\n", route, addr, contentType)
		if authenticated {
			headers += "Cookie: " + cookie.String() + "\r\nX-CSRF-Token: " + csrf + "\r\n"
		}
		if _, err = io.WriteString(conn, headers+"\r\n"+prefix); err != nil {
			t.Fatal(err)
		}
		response, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal("stalled body did not terminate", err)
		}
		defer response.Body.Close()
		io.Copy(io.Discard, response.Body)
		return response.StatusCode
	}
	if code := sendPartial("/api/login", "application/json", `{"password":"`, false); code != 408 {
		t.Fatal("JSON stalled body status", code)
	}
	part := "--slow-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"slow.bin\"\r\nContent-Type: application/octet-stream\r\n\r\npartial bytes"
	if code := sendPartial("/api/files", "multipart/form-data; boundary=slow-boundary", part, true); code != 408 {
		t.Fatal("upload stalled body status", code)
	}
	s.Store.mu.Lock()
	reserved := s.Store.reserved
	uploads := len(s.Store.uploads)
	s.Store.mu.Unlock()
	if reserved != 0 || uploads != 0 || len(s.uploadSlots) != 0 {
		t.Fatalf("timed out upload leaked resources: %d %d %d", reserved, uploads, len(s.uploadSlots))
	}
	entries, _ := os.ReadDir(filepath.Join(s.config.DataDir, "tmp"))
	if len(entries) != 0 {
		t.Fatal("timed out upload leaked file")
	}
}

func TestSearchSnippetPreservesText(t *testing.T) {
	s := testServer(t, testConfig(t))
	for _, tc := range []struct{ prefix, needle string }{
		{strings.Repeat("项目", 40), "XY42.+"},
		{strings.Repeat("文", 400), strings.Repeat("图", 254) + "A"},
	} {
		text := tc.prefix + tc.needle + "尾部"
		added, err := s.Store.AddText("标题", text, true)
		if err != nil {
			t.Fatal(err)
		}
		list, err := s.Store.List(ListOptions{Limit: 60, Type: "pinned", Sort: "size", Query: strings.ToLower(tc.needle)})
		if err != nil || len(list.Items) != 1 {
			t.Fatalf("search: %v %+v", err, list)
		}
		got := list.Items[0]
		if !strings.Contains(got.Snippet, tc.needle) || len([]rune(got.Snippet)) > 280 || got.ID != added.ID {
			t.Fatalf("wrong snippet: %q", got.Snippet)
		}
		if got.TextTruncated != (len([]rune(text)) > 280) || !strings.HasPrefix(text, got.Text) {
			t.Fatal("search changed preview")
		}
		full, err := s.Store.Get(got.ID)
		if err != nil || full.Text != text || full.Snippet != "" {
			t.Fatal("search changed original", err)
		}
	}
}
