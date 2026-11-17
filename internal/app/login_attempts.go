package app

import (
	"database/sql"
	"errors"
	"time"
)

type loginAttempt struct {
	Failures     int
	BlockedUntil time.Time
}

func (entry loginAttempt) blocked(now time.Time) bool { return entry.BlockedUntil.After(now) }
func (entry loginAttempt) banned(now time.Time) bool {
	return entry.Failures >= 10 && entry.blocked(now)
}

func (s *Store) loginAttemptLocked(ip string) (loginAttempt, error) {
	var entry loginAttempt
	var until int64
	err := s.db.QueryRow("SELECT failures,blocked_until FROM login_attempts WHERE ip=?", ip).Scan(&entry.Failures, &until)
	if errors.Is(err, sql.ErrNoRows) {
		return loginAttempt{}, nil
	}
	if until > 0 {
		entry.BlockedUntil = time.UnixMilli(until).UTC()
	}
	return entry, err
}

func (s *Store) LoginAttempt(ip string) (loginAttempt, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loginAttemptLocked(ip)
}

// Recheck the lock after password verification so concurrent requests cannot
// skip a threshold, extend a ban, or obtain a session after another request
// has locked the IP. Password hashing itself never holds the store mutex.
func (s *Store) RecordLoginResult(ip string, correct bool, now time.Time) (loginAttempt, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, err := s.loginAttemptLocked(ip)
	if err != nil || entry.blocked(now) {
		return entry, err
	}
	if correct {
		_, err = s.db.Exec("DELETE FROM login_attempts WHERE ip=?", ip)
		return loginAttempt{}, err
	}
	if entry.Failures < 15 {
		entry.Failures++
	}
	var delay time.Duration
	switch entry.Failures {
	case 5:
		delay = 3 * time.Minute
	case 10:
		delay = 48 * time.Hour
	case 15:
		delay = 30 * 24 * time.Hour
	}
	entry.BlockedUntil = time.Time{}
	var until int64
	if delay > 0 {
		entry.BlockedUntil = now.Add(delay)
		until = entry.BlockedUntil.UnixMilli()
	}
	_, err = s.db.Exec(`INSERT INTO login_attempts(ip,failures,blocked_until) VALUES(?,?,?)
		ON CONFLICT(ip) DO UPDATE SET failures=excluded.failures,blocked_until=excluded.blocked_until`, ip, entry.Failures, until)
	return entry, err
}
