package app

import (
	"encoding/json"
	"net"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

func lockoutServer(t *testing.T, c Config, now func() time.Time) *Server {
	t.Helper()
	s := testServer(t, c)
	s.auth.now = now
	// These tests exercise policy and races, not bcrypt's cost parameter.
	hash, err := bcrypt.GenerateFromPassword([]byte(c.Password), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	s.auth.hash = hash
	return s
}

func loginFrom(s *Server, ip, password string, forwarded ...string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]string{"password": password})
	r := httptest.NewRequest("POST", "/api/login", strings.NewReader(string(body)))
	r.RemoteAddr = net.JoinHostPort(ip, "4567")
	r.Header.Set("Content-Type", "application/json")
	for _, value := range forwarded {
		r.Header.Add("X-Forwarded-For", value)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func assertBlock(t *testing.T, w *httptest.ResponseRecorder, failures int, until time.Time, seconds int) {
	t.Helper()
	if w.Code != 429 || w.Header().Get("Retry-After") != strconv.Itoa(seconds) || w.Header().Get("Set-Cookie") != "" {
		t.Fatalf("block status=%d retry=%q cookie=%q body=%s", w.Code, w.Header().Get("Retry-After"), w.Header().Get("Set-Cookie"), w.Body)
	}
	var body struct {
		Failures int       `json:"failed_attempts"`
		Until    time.Time `json:"blocked_until"`
		Retry    int       `json:"retry_after"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Failures != failures || !body.Until.Equal(until) || body.Retry != seconds {
		t.Fatalf("wrong block response: %s (%v)", w.Body, err)
	}
}

func TestLoginLockoutStagesAndExpiry(t *testing.T) {
	c := testConfig(t)
	now := time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)
	s := lockoutServer(t, c, func() time.Time { return now })
	ip := "198.51.100.20"
	for failure := 1; failure <= 15; failure++ {
		w := loginFrom(s, ip, "wrong")
		delays := map[int]time.Duration{5: 3 * time.Minute, 10: 48 * time.Hour, 15: 30 * 24 * time.Hour}
		delay := delays[failure]
		if delay == 0 {
			if w.Code != 401 {
				t.Fatalf("failure %d: %d %s", failure, w.Code, w.Body)
			}
			continue
		}
		until := now.Add(delay)
		assertBlock(t, w, failure, until, int(delay.Seconds()))
		// Blocked requests neither increment the counter nor move the deadline,
		// even when the correct password or a forged forwarding header is sent.
		assertBlock(t, loginFrom(s, ip, "wrong"), failure, until, int(delay.Seconds()))
		assertBlock(t, loginFrom(s, ip, c.Password), failure, until, int(delay.Seconds()))
		assertBlock(t, loginFrom(s, ip, "wrong", "203.0.113.99"), failure, until, int(delay.Seconds()))
		if w := loginFrom(s, "198.51.100.21", c.Password); w.Code != 200 {
			t.Fatalf("other IP blocked: %d", w.Code)
		}
		now = until.Add(-time.Millisecond)
		assertBlock(t, loginFrom(s, ip, c.Password), failure, until, 1)
		now = until
	}
	// Once the highest level is reached, another failure after expiry starts
	// another 30-day ban; a successful login after expiry clears the history.
	assertBlock(t, loginFrom(s, ip, "wrong"), 15, now.Add(30*24*time.Hour), 30*24*60*60)
	now = now.Add(30 * 24 * time.Hour)
	if w := loginFrom(s, ip, c.Password); w.Code != 200 {
		t.Fatalf("login after final expiry: %d %s", w.Code, w.Body)
	}
	entry, err := s.Store.LoginAttempt(ip)
	if err != nil || entry.Failures != 0 || !entry.BlockedUntil.IsZero() {
		t.Fatalf("success did not clear history: %+v %v", entry, err)
	}
}

func TestSuccessfulLoginResetsOnlyItsIP(t *testing.T) {
	c := testConfig(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	s := lockoutServer(t, c, func() time.Time { return now })
	for i := 0; i < 4; i++ {
		if w := loginFrom(s, "192.0.2.1", "wrong"); w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
	loginFrom(s, "192.0.2.2", "wrong")
	if w := loginFrom(s, "192.0.2.1", c.Password); w.Code != 200 {
		t.Fatal(w.Code)
	}
	entry, _ := s.Store.LoginAttempt("192.0.2.1")
	other, _ := s.Store.LoginAttempt("192.0.2.2")
	if entry.Failures != 0 || other.Failures != 1 {
		t.Fatalf("wrong reset: own=%+v other=%+v", entry, other)
	}
	for i := 1; i <= 5; i++ {
		w := loginFrom(s, "192.0.2.1", "wrong")
		if i < 5 && w.Code != 401 {
			t.Fatalf("new failure %d: %d", i, w.Code)
		}
		if i == 5 {
			assertBlock(t, w, 5, now.Add(3*time.Minute), 180)
		}
	}
}

func TestLoginLockoutSurvivesRestart(t *testing.T) {
	c := testConfig(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	clock := func() time.Time { return now }
	s := lockoutServer(t, c, clock)
	for i := 1; i <= 10; i++ {
		loginFrom(s, "192.0.2.1", "wrong")
		if i == 5 {
			now = now.Add(3 * time.Minute)
		}
	}
	for i := 0; i < 4; i++ {
		loginFrom(s, "192.0.2.2", "wrong")
	}
	until := now.Add(48 * time.Hour)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := lockoutServer(t, c, clock)
	restarted.auth.clean()
	assertBlock(t, loginFrom(restarted, "192.0.2.1", c.Password), 10, until, 48*60*60)
	assertBlock(t, loginFrom(restarted, "192.0.2.2", "wrong"), 5, now.Add(3*time.Minute), 180)
}

func TestLoginPolicyIgnoresMalformedRequestsAndFailsClosed(t *testing.T) {
	c := testConfig(t)
	s := lockoutServer(t, c, func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) })
	for _, tc := range []struct {
		body, contentType, origin string
		status                    int
	}{
		{`{"password":`, "application/json", "", 400},
		{`{"password":"wrong"}`, "text/plain", "", 415},
		{`{"password":"wrong"}`, "application/json", "https://attacker.example", 403},
		{`{"password":"` + strings.Repeat("a", 5000) + `"}`, "application/json", "", 413},
	} {
		r := httptest.NewRequest("POST", "/api/login", strings.NewReader(tc.body))
		r.RemoteAddr = "192.0.2.1:1234"
		r.Header.Set("Content-Type", tc.contentType)
		r.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("malformed request got %d, want %d", w.Code, tc.status)
		}
	}
	entry, err := s.Store.LoginAttempt("192.0.2.1")
	if err != nil || entry.Failures != 0 {
		t.Fatalf("malformed input counted as a password guess: %+v %v", entry, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	w := loginFrom(s, "192.0.2.1", c.Password)
	if w.Code != 500 || w.Header().Get("Set-Cookie") != "" {
		t.Fatalf("unavailable policy store did not fail closed: %d", w.Code)
	}
}

func TestConcurrentLoginFailuresCannotSkipOrExtendLock(t *testing.T) {
	c := testConfig(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	s := lockoutServer(t, c, func() time.Time { return now })
	for i := 0; i < 4; i++ {
		if w := loginFrom(s, "192.0.2.1", "wrong"); w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
	var workers sync.WaitGroup
	results := make(chan int, 24)
	start := make(chan struct{})
	for i := 0; i < 24; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			results <- loginFrom(s, "192.0.2.1", "wrong").Code
		}()
	}
	close(start)
	workers.Wait()
	close(results)
	for status := range results {
		if status != 429 {
			t.Errorf("concurrent fifth failure returned %d", status)
		}
	}
	entry, err := s.Store.LoginAttempt("192.0.2.1")
	if err != nil || entry.Failures != 5 || !entry.BlockedUntil.Equal(now.Add(3*time.Minute)) {
		t.Fatalf("concurrent requests changed lock: %+v %v", entry, err)
	}
	// Simulate a correct verification that started before another request
	// installed the lock. Committing that result must not clear the lock.
	after, err := s.Store.RecordLoginResult("192.0.2.1", true, now)
	if err != nil || after != entry {
		t.Fatalf("in-flight success bypassed lock: %+v %v", after, err)
	}
}

func TestIPBanProtectsContentAndAllowsLogout(t *testing.T) {
	c := testConfig(t)
	c.SessionTTL = 90 * 24 * time.Hour
	now := time.Now().UTC().Truncate(time.Millisecond)
	s := lockoutServer(t, c, func() time.Time { return now })
	cookie, csrf := login(t, s)
	for i := 1; i <= 10; i++ {
		loginFrom(s, "127.0.0.1", "wrong")
		if i == 5 {
			if w := request(s, "GET", "/api/items", "", cookie, ""); w.Code != 200 {
				t.Fatalf("short login cooldown affected an existing session: %d", w.Code)
			}
			withoutCookie := request(s, "GET", "/api/session", "", nil, "")
			if !strings.Contains(withoutCookie.Body.String(), `"retry_after":180`) {
				t.Fatalf("cooldown lost on page reload: %s", withoutCookie.Body)
			}
			now = now.Add(3 * time.Minute)
		}
	}
	for _, url := range []string{"/api/items", "/api/settings", "/api/items/unknown/download", "/api/items/unknown/preview"} {
		w := request(s, "GET", url, "", cookie, "")
		assertBlock(t, w, 10, now.Add(48*time.Hour), 48*60*60)
	}
	assertBlock(t, request(s, "POST", "/api/texts", `{"text":"must not be saved"}`, cookie, csrf), 10, now.Add(48*time.Hour), 48*60*60)
	w := request(s, "GET", "/api/session", "", cookie, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"authenticated":false`) || !strings.Contains(w.Body.String(), `"failed_attempts":10`) {
		t.Fatalf("blocked session reload: %d %s", w.Code, w.Body)
	}
	for _, url := range []string{"/", "/healthz"} {
		if w := request(s, "GET", url, "", nil, ""); w.Code != 200 {
			t.Fatalf("public readiness/login UI blocked: %s %d", url, w.Code)
		}
	}
	if w := request(s, "POST", "/api/logout", "", cookie, csrf); w.Code != 204 {
		t.Fatalf("blocked IP cannot sign out: %d", w.Code)
	}
}

func TestClientIPTrustAndCanonicalization(t *testing.T) {
	a := &auth{trusted: []netip.Prefix{netip.MustParsePrefix("10.20.0.0/24"), netip.MustParsePrefix("2001:db8:1::/64")}}
	for _, tc := range []struct {
		name, peer string
		headers    []string
		want       string
		invalid    bool
	}{
		{"direct ignores spoof", "198.51.100.9:1234", []string{"203.0.113.1"}, "198.51.100.9", false},
		{"direct ignores malformed spoof", "198.51.100.9:1234", []string{"invalid"}, "198.51.100.9", false},
		{"mapped IPv4", "[::ffff:198.51.100.9]:1234", nil, "198.51.100.9", false},
		{"normalized IPv6", "[2001:DB8:0:0:0:0:0:9]:1234", nil, "2001:db8::9", false},
		{"IPv6 zone", "[fe80::1%en0]:1234", nil, "fe80::1", false},
		{"trusted peer", "10.20.0.2:1234", []string{"198.51.100.9"}, "198.51.100.9", false},
		{"trusted chain", "10.20.0.2:1234", []string{"spoofed, 198.51.100.9, 10.20.0.3"}, "198.51.100.9", false},
		{"multiple headers", "10.20.0.2:1234", []string{"203.0.113.1", "198.51.100.9, 10.20.0.3"}, "198.51.100.9", false},
		{"trusted IPv6", "[2001:db8:1::2]:1234", []string{"2001:db8:2::9"}, "2001:db8:2::9", false},
		{"forwarded mapped IPv4", "10.20.0.2:1234", []string{"::ffff:198.51.100.9"}, "198.51.100.9", false},
		{"missing forwarding", "10.20.0.2:1234", nil, "10.20.0.2", false},
		{"malformed forwarding", "10.20.0.2:1234", []string{"not-an-ip"}, "", true},
		{"oversized forwarding", "10.20.0.2:1234", []string{strings.Repeat("x", 4097)}, "", true},
		{"too many hops", "10.20.0.2:1234", []string{strings.Repeat("10.20.0.3,", 32) + "198.51.100.9"}, "", true},
		{"invalid peer", "not-an-address", nil, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/", nil)
			r.RemoteAddr = tc.peer
			for _, header := range tc.headers {
				r.Header.Add("X-Forwarded-For", header)
			}
			got, err := a.clientIP(r)
			if (err != nil) != tc.invalid || got != tc.want {
				t.Fatalf("got %q, %v; want %q, invalid=%v", got, err, tc.want, tc.invalid)
			}
		})
	}
}

func TestTrustedProxyClientsHaveIndependentLockouts(t *testing.T) {
	c := testConfig(t)
	c.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("10.20.0.2/32")}
	now := time.Now().UTC().Truncate(time.Millisecond)
	s := lockoutServer(t, c, func() time.Time { return now })
	for i := 0; i < 5; i++ {
		loginFrom(s, "10.20.0.2", "wrong", "198.51.100.9")
	}
	assertBlock(t, loginFrom(s, "10.20.0.2", c.Password, "203.0.113.99, 198.51.100.9"), 5, now.Add(3*time.Minute), 180)
	if w := loginFrom(s, "10.20.0.2", c.Password, "198.51.100.10"); w.Code != 200 {
		t.Fatalf("another proxy client was locked: %d %s", w.Code, w.Body)
	}
	proxy, _ := s.Store.LoginAttempt("10.20.0.2")
	if proxy.Failures != 0 {
		t.Fatalf("proxy itself was counted: %+v", proxy)
	}
	// The same address cannot evade its lock by using mapped IPv6 or by
	// sending forwarding headers directly instead of through the proxy.
	assertBlock(t, loginFrom(s, "::ffff:198.51.100.9", c.Password, "198.51.100.10"), 5, now.Add(3*time.Minute), 180)
}

func TestTrustedProxyConfiguration(t *testing.T) {
	t.Setenv("PUREBOARD_PASSWORD", "test-password-123")
	t.Setenv("PUREBOARD_PASSWORD_FILE", "")
	t.Setenv("PUREBOARD_TRUSTED_PROXIES", "127.0.0.1, ::1/128, 10.20.0.3/24, ::ffff:192.0.2.1/128")
	c, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"127.0.0.1/32", "::1/128", "10.20.0.0/24", "192.0.2.1/32"}
	if len(c.TrustedProxies) != len(want) {
		t.Fatal(c.TrustedProxies)
	}
	for i, prefix := range c.TrustedProxies {
		if prefix.String() != want[i] {
			t.Fatalf("prefix %d: %s", i, prefix)
		}
	}
	for _, value := range []string{"proxy.example", "127.0.0.1,", "10.0.0.1/99", "fe80::1%en0", "::ffff:192.0.2.1/80"} {
		t.Setenv("PUREBOARD_TRUSTED_PROXIES", value)
		if _, err := LoadConfig(); err == nil {
			t.Errorf("accepted invalid trusted proxy %q", value)
		}
	}
}
