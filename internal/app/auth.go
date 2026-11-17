package app

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

type session struct {
	csrf    string
	expires time.Time
}
type attempt struct {
	count int
	start time.Time
}
type auth struct {
	mu       sync.Mutex
	hash     []byte
	sessions map[string]session
	attempts map[string]attempt
	global   attempt
	ttl      time.Duration
	secure   bool
	origin   string
	trusted  []netip.Prefix
	now      func() time.Time
}

const cookieName = "pureboard_session"

func newAuth(c Config) (*auth, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(c.Password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	return &auth{hash: hash, sessions: map[string]session{}, attempts: map[string]attempt{}, ttl: c.SessionTTL, secure: c.SecureCookie, origin: strings.TrimRight(c.PublicURL, "/"), trusted: c.TrustedProxies, now: func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }}, nil
}
func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
func (a *auth) lookup(r *http.Request) (session, bool) {
	cookie, err := r.Cookie(cookieName)
	if err != nil || len(cookie.Value) != 48 {
		return session{}, false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	key := tokenHash(cookie.Value)
	s, ok := a.sessions[key]
	if ok && !s.expires.After(a.now()) {
		delete(a.sessions, key)
		return session{}, false
	}
	return s, ok
}
func (a *auth) cookie(w http.ResponseWriter, token string, expiry time.Time, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: token, Path: "/", HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteStrictMode, Expires: expiry, MaxAge: maxAge})
}
func (a *auth) start(w http.ResponseWriter, r *http.Request) session {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	for key, s := range a.sessions {
		if !s.expires.After(now) {
			delete(a.sessions, key)
		}
	}
	if old, e := r.Cookie(cookieName); e == nil {
		delete(a.sessions, tokenHash(old.Value))
	}
	if len(a.sessions) >= 256 {
		var oldest string
		var expiry time.Time
		for key, s := range a.sessions {
			if oldest == "" || s.expires.Before(expiry) {
				oldest = key
				expiry = s.expires
			}
		}
		delete(a.sessions, oldest)
	}
	token := randomID()
	s := session{csrf: randomID(), expires: now.Add(a.ttl)}
	a.sessions[tokenHash(token)] = s
	a.cookie(w, token, s.expires, int(a.ttl.Seconds()))
	return s
}
func (a *auth) logout(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	if cookie, err := r.Cookie(cookieName); err == nil {
		delete(a.sessions, tokenHash(cookie.Value))
	}
	a.mu.Unlock()
	a.cookie(w, "", time.Unix(1, 0), -1)
}
func (a *auth) validOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return r.Header.Get("Sec-Fetch-Site") != "cross-site"
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	expected := a.origin
	if expected == "" {
		scheme := "http"
		if r.TLS != nil || a.secure {
			scheme = "https"
		}
		expected = scheme + "://" + r.Host
	}
	return origin == expected
}
func (a *auth) csrfOK(r *http.Request, s session) bool {
	provided := r.Header.Get("X-CSRF-Token")
	return a.validOrigin(r) && len(provided) == len(s.csrf) && subtle.ConstantTimeCompare([]byte(provided), []byte(s.csrf)) == 1
}
func parseClientAddr(value string) (netip.Addr, error) {
	addr, err := netip.ParseAddr(value)
	if err != nil {
		addrPort, portErr := netip.ParseAddrPort(value)
		if portErr != nil {
			return netip.Addr{}, errors.New("invalid client IP")
		}
		addr = addrPort.Addr()
	}
	return addr.WithZone("").Unmap(), nil
}

func (a *auth) trusts(addr netip.Addr) bool {
	for _, prefix := range a.trusted {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func (a *auth) clientIP(r *http.Request) (string, error) {
	addr, err := parseClientAddr(r.RemoteAddr)
	if err != nil {
		return "", err
	}
	if !a.trusts(addr) {
		return addr.String(), nil
	}
	header := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if header == "" {
		return addr.String(), nil
	}
	if len(header) > 4096 {
		return "", errors.New("forwarded client IP chain is too long")
	}
	chain := strings.Split(header, ",")
	if len(chain) > 32 {
		return "", errors.New("too many forwarded client IPs")
	}
	// Only walk through explicitly trusted peers, from the server outward.
	// Any attacker-supplied values left of the first untrusted hop are ignored.
	for i := len(chain) - 1; i >= 0 && a.trusts(addr); i-- {
		addr, err = parseClientAddr(strings.TrimSpace(chain[i]))
		if err != nil {
			return "", err
		}
	}
	return addr.String(), nil
}

// A separate short request-rate limit bounds expensive password checks. It
// includes successful and malformed requests, unlike the durable failure count.
func (a *auth) allowLogin(ip string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	if now.Sub(a.global.start) >= time.Minute {
		a.global = attempt{start: now}
	}
	if a.global.count >= 60 {
		return false
	}
	entry := a.attempts[ip]
	if now.Sub(entry.start) >= time.Minute {
		entry = attempt{start: now}
	}
	if entry.count >= 10 {
		return false
	}
	if len(a.attempts) > 4096 {
		for key, v := range a.attempts {
			if now.Sub(v.start) >= time.Minute {
				delete(a.attempts, key)
			}
		}
		if len(a.attempts) > 4096 {
			return false
		}
	}
	entry.count++
	a.global.count++
	a.attempts[ip] = entry
	return true
}
func (a *auth) clean() {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	for key, s := range a.sessions {
		if !s.expires.After(now) {
			delete(a.sessions, key)
		}
	}
	for key, v := range a.attempts {
		if now.Sub(v.start) >= time.Minute {
			delete(a.attempts, key)
		}
	}
}
