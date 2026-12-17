package app

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

var (
	ErrNotFound = errors.New("内容不存在")
	ErrCapacity = errors.New("共享空间容量不足")
	ErrBusy     = errors.New("文件正在传输，请稍后重试")
)

type Item struct {
	ID            string     `json:"id"`
	Type          string     `json:"type"`
	Name          string     `json:"name"`
	Text          string     `json:"text,omitempty"`
	Snippet       string     `json:"snippet,omitempty"`
	TextTruncated bool       `json:"text_truncated,omitempty"`
	Size          int64      `json:"size"`
	MIME          string     `json:"mime_type"`
	CreatedAt     time.Time  `json:"created_at"`
	LastUsedAt    time.Time  `json:"last_used_at"`
	Pinned        bool       `json:"pinned"`
	ExpiresAt     *time.Time `json:"expires_at"`
	path          string
}

type Settings struct {
	Version       string `json:"version"`
	RetentionDays int    `json:"retention_days"`
}
type Store struct {
	db              *sql.DB
	lock            *os.File
	closed          bool
	mu              sync.Mutex // Coordinates publication, use, quota, cleanup and opening downloads.
	dir             string
	maxTotal        int64
	used, reserved  int64
	retention       int
	settingsVersion string
	active          map[string]int
	uploads         map[string]bool
	now             func() time.Time
}

func OpenStore(c Config) (*Store, error) {
	for _, sub := range []string{"", "files", "tmp"} {
		if err := os.MkdirAll(filepath.Join(c.DataDir, sub), 0700); err != nil {
			return nil, err
		}
	}
	lock, err := os.OpenFile(filepath.Join(c.DataDir, ".pureboard.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New("data directory is already used by another PureBoard process")
	}
	keepLock := false
	defer func() {
		if !keepLock {
			unix.Flock(int(lock.Fd()), unix.LOCK_UN)
			lock.Close()
		}
	}()
	dbPath := filepath.Join(c.DataDir, "app.db")
	files, err := os.ReadDir(filepath.Join(c.DataDir, "files"))
	if err != nil {
		return nil, err
	}
	info, statErr := os.Stat(dbPath)
	if statErr != nil && !os.IsNotExist(statErr) {
		return nil, statErr
	}
	if len(files) > 0 && (os.IsNotExist(statErr) || info.Size() == 0) {
		return nil, errors.New("data files exist but app.db is missing or empty; restore the matching database before starting PureBoard")
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	var hasSchema int
	if err = db.QueryRow("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='items'").Scan(&hasSchema); err != nil {
		db.Close()
		return nil, err
	}
	if hasSchema == 0 && len(files) > 0 {
		db.Close()
		return nil, errors.New("data files exist but the database has no PureBoard schema; restore the matching database")
	}
	if _, err = db.Exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY,type TEXT NOT NULL,name TEXT NOT NULL,text TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL,mime TEXT NOT NULL,path TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,used INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS items_used ON items(used); CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), retention INTEGER NOT NULL);`); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec("INSERT OR IGNORE INTO settings(id,retention) VALUES(1,?)", c.RetentionDays); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS login_attempts (
		ip TEXT PRIMARY KEY,
		failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 15),
		blocked_until INTEGER NOT NULL DEFAULT 0
	)`); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{settingsVersion: randomID(), db: db, lock: lock, dir: c.DataDir, maxTotal: c.MaxTotalBytes, active: map[string]int{}, uploads: map[string]bool{}, now: func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }}
	if err = db.QueryRow("SELECT retention FROM settings WHERE id=1").Scan(&s.retention); err != nil {
		db.Close()
		return nil, err
	}
	if err = s.recoverFiles(); err != nil {
		db.Close()
		return nil, err
	}
	if err = db.QueryRow("SELECT COALESCE(SUM(size),0) FROM items").Scan(&s.used); err != nil {
		db.Close()
		return nil, err
	}
	keepLock = true
	return s, nil
}
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	err := s.db.Close()
	unlockErr := unix.Flock(int(s.lock.Fd()), unix.LOCK_UN)
	closeErr := s.lock.Close()
	return errors.Join(err, unlockErr, closeErr)
}
func randomID() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

const columns = "id,type,name,text,size,mime,path,created,used,pinned"

type scanner interface{ Scan(...any) error }

func scanItem(row scanner, truncated ...bool) (Item, error) {
	var i Item
	var created, used int64
	args := []any{&i.ID, &i.Type, &i.Name, &i.Text, &i.Size, &i.MIME, &i.path, &created, &used, &i.Pinned}
	if len(truncated) > 0 && truncated[0] {
		args = append(args, &i.TextTruncated, &i.Snippet)
	}
	err := row.Scan(args...)
	i.CreatedAt = time.UnixMilli(created).UTC()
	i.LastUsedAt = time.UnixMilli(used).UTC()
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return i, err
}
func (s *Store) decorate(i Item) Item {
	if !i.Pinned && s.retention > 0 {
		t := i.LastUsedAt.Add(time.Duration(s.retention) * 24 * time.Hour)
		i.ExpiresAt = &t
	}
	return i
}
func (s *Store) getLocked(id string) (Item, error) {
	i, err := scanItem(s.db.QueryRow("SELECT "+columns+" FROM items WHERE id=?", id))
	return s.decorate(i), err
}
func (s *Store) Get(id string) (Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getLocked(id)
}
func (s *Store) Settings() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settingsLocked()
}
func (s *Store) settingsLocked() Settings {
	return Settings{Version: s.settingsVersion, RetentionDays: s.retention}
}

// The data directory has one exclusive owner. Rotate the token on startup
// and after each write so even a change back to the same value invalidates drafts.
var errSettingsConflict = errors.New("空间设置已由其他设备更新")

func (s *Store) SetRetention(n int, version string) (Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if version != s.settingsVersion {
		return s.settingsLocked(), errSettingsConflict
	}
	if n < 0 || n > 3650 {
		return Settings{}, errors.New("自动清理期限必须是 0–3650 天")
	}
	if _, err := s.db.Exec("UPDATE settings SET retention=? WHERE id=1", n); err != nil {
		return Settings{}, err
	}
	s.retention = n
	s.settingsVersion = randomID()
	return s.settingsLocked(), nil
}
func (s *Store) Use(id string) (Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i, err := s.getLocked(id)
	if err != nil {
		return i, err
	}
	return s.touchLocked(i)
}
func (s *Store) touchLocked(i Item) (Item, error) {
	i.LastUsedAt = s.now()
	_, err := s.db.Exec("UPDATE items SET used=? WHERE id=?", i.LastUsedAt.UnixMilli(), i.ID)
	i.ExpiresAt = nil
	return s.decorate(i), err
}
func (s *Store) Pin(id string, pin bool) (Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i, err := s.getLocked(id)
	if err != nil {
		return i, err
	}
	if i.Pinned && !pin {
		i.LastUsedAt = s.now()
	}
	i.Pinned = pin
	i.ExpiresAt = nil
	_, err = s.db.Exec("UPDATE items SET pinned=?,used=? WHERE id=?", pin, i.LastUsedAt.UnixMilli(), id)
	return s.decorate(i), err
}
func (s *Store) insertLocked(i Item) (Item, error) {
	_, err := s.db.Exec("INSERT INTO items("+columns+") VALUES(?,?,?,?,?,?,?,?,?,?)", i.ID, i.Type, i.Name, i.Text, i.Size, i.MIME, i.path, i.CreatedAt.UnixMilli(), i.LastUsedAt.UnixMilli(), i.Pinned)
	if err == nil {
		s.used += i.Size
	}
	return s.decorate(i), err
}
func (s *Store) AddText(name, text string, pin bool) (Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	size := int64(len(text))
	if size > s.maxTotal-s.used-s.reserved {
		return Item{}, ErrCapacity
	}
	now := s.now()
	return s.insertLocked(Item{ID: randomID(), Type: "text", Name: name, Text: text, Size: size, MIME: "text/plain; charset=utf-8", CreatedAt: now, LastUsedAt: now, Pinned: pin})
}
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i, err := s.getLocked(id)
	if err != nil {
		return err
	}
	return s.deleteLocked(i)
}
func (s *Store) deleteLocked(i Item) error {
	if s.active[i.ID] > 0 {
		return ErrBusy
	}
	if i.path != "" {
		if err := os.Remove(filepath.Join(s.dir, "files", i.path)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if _, err := s.db.Exec("DELETE FROM items WHERE id=?", i.ID); err != nil {
		return err
	}
	s.used -= i.Size
	return nil
}

type ListOptions struct {
	Type, Query, Sort string
	Limit, Offset     int
}
type ListResult struct {
	Items         []Item         `json:"items"`
	Total         int            `json:"total"`
	Counts        map[string]int `json:"counts"`
	UsedBytes     int64          `json:"used_bytes"`
	MaxTotalBytes int64          `json:"max_total_bytes"`
	MaxFileBytes  int64          `json:"max_file_bytes"`
}

func (s *Store) List(o ListOptions) (ListResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := ListResult{Items: []Item{}, Counts: map[string]int{"all": 0, "text": 0, "image": 0, "file": 0, "pinned": 0}, UsedBytes: s.used, MaxTotalBytes: s.maxTotal}
	rows, err := s.db.Query("SELECT type,COUNT(*),SUM(pinned) FROM items GROUP BY type")
	if err != nil {
		return r, err
	}
	for rows.Next() {
		var kind string
		var count, pinned int
		if err = rows.Scan(&kind, &count, &pinned); err != nil {
			rows.Close()
			return r, err
		}
		r.Counts[kind] = count
		r.Counts["all"] += count
		r.Counts["pinned"] += pinned
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return r, err
	}
	where := " WHERE 1=1"
	args := []any{}
	if o.Type == "pinned" {
		where += " AND pinned=1"
	} else if o.Type != "" && o.Type != "all" {
		where += " AND type=?"
		args = append(args, o.Type)
	}
	if o.Query != "" {
		where += " AND (instr(lower(name),lower(?))>0 OR instr(lower(text),lower(?))>0)"
		args = append(args, o.Query, o.Query)
	}
	if err = s.db.QueryRow("SELECT COUNT(*) FROM items"+where, args...).Scan(&r.Total); err != nil {
		return r, err
	}
	order := "created DESC,id DESC"
	switch o.Sort {
	case "oldest":
		order = "created ASC,id ASC"
	case "name":
		order = "name COLLATE NOCASE ASC,id ASC"
	case "size":
		order = "size DESC,created DESC,id DESC"
	}
	args = append(args, o.Limit, o.Offset)
	listColumns := strings.Replace(columns, ",text,", ",substr(text,1,280),", 1) + ",length(text)>280"
	// Keep the original preview and truncation flag intact for copying and opening.
	// SQLite counts Unicode characters, so even a 255-character match fits this window.
	if o.Query != "" {
		listColumns += ",substr(text,max(1,instr(lower(text),lower(?))-10),280)"
		args = append([]any{o.Query}, args...)
	} else {
		listColumns += ",''"
	}
	rows, err = s.db.Query("SELECT "+listColumns+" FROM items"+where+" ORDER BY "+order+" LIMIT ? OFFSET ?", args...)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	for rows.Next() {
		i, e := scanItem(rows, true)
		if e != nil {
			return r, e
		}
		r.Items = append(r.Items, s.decorate(i))
	}
	return r, rows.Err()
}

// Acquire atomically refreshes activity and registers a reader before releasing the
// lifecycle lock, so cleanup cannot unlink a file between lookup and streaming.
func (s *Store) Acquire(id string, touch bool) (Item, *os.File, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i, err := s.getLocked(id)
	if err != nil {
		return i, nil, nil, err
	}
	var file *os.File
	if i.path != "" {
		file, err = os.Open(filepath.Join(s.dir, "files", i.path))
		if err != nil {
			return i, nil, nil, err
		}
	}
	if touch {
		i, err = s.touchLocked(i)
		if err != nil {
			if file != nil {
				file.Close()
			}
			return i, nil, nil, err
		}
	}
	s.active[id]++
	var once sync.Once
	release := func() {
		once.Do(func() {
			if file != nil {
				file.Close()
			}
			s.mu.Lock()
			s.active[id]--
			if s.active[id] == 0 {
				delete(s.active, id)
			}
			s.mu.Unlock()
		})
	}
	return i, file, release, nil
}

// Cleanup bounds working memory independently of the amount of expired text.
// Each batch rechecks retention under the lifecycle lock; concurrent use and pin
// mutations can run between batches, and active readers are always skipped.
func (s *Store) Cleanup(ctx context.Context) error {
	cursor := ""
	for {
		next, count, err := s.cleanupBatch(ctx, cursor)
		if err != nil {
			return err
		}
		if count < 200 {
			break
		}
		cursor = next
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	entries, err := os.ReadDir(filepath.Join(s.dir, "tmp"))
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || s.uploads[entry.Name()] {
			continue
		}
		info, e := entry.Info()
		if e != nil {
			return e
		}
		if s.now().Sub(info.ModTime()) > 24*time.Hour {
			if e = os.Remove(filepath.Join(s.dir, "tmp", entry.Name())); e != nil {
				return e
			}
		}
	}
	return nil
}

func (s *Store) cleanupBatch(ctx context.Context, cursor string) (string, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return cursor, 0, err
	}
	if s.retention == 0 {
		return cursor, 0, nil
	}
	cutoff := s.now().Add(-time.Duration(s.retention) * 24 * time.Hour).UnixMilli()
	rows, err := s.db.QueryContext(ctx, "SELECT id,path,size FROM items WHERE pinned=0 AND used<=? AND id>? ORDER BY id LIMIT 200", cutoff, cursor)
	if err != nil {
		return cursor, 0, err
	}
	expired := make([]Item, 0, 200)
	for rows.Next() {
		var item Item
		if err = rows.Scan(&item.ID, &item.path, &item.Size); err != nil {
			rows.Close()
			return cursor, 0, err
		}
		expired = append(expired, item)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return cursor, 0, err
	}
	for _, item := range expired {
		cursor = item.ID
		if err = ctx.Err(); err != nil {
			return cursor, len(expired), err
		}
		if s.active[item.ID] > 0 {
			continue
		}
		if err = s.deleteLocked(item); err != nil {
			return cursor, len(expired), err
		}
	}
	return cursor, len(expired), nil
}

func (s *Store) recoverFiles() error {
	rows, err := s.db.Query("SELECT id,path FROM items WHERE path<>''")
	if err != nil {
		return err
	}
	known := map[string]string{}
	for rows.Next() {
		var id, path string
		if err = rows.Scan(&id, &path); err != nil {
			rows.Close()
			return err
		}
		if filepath.Base(path) != path || strings.ContainsAny(path, "/\\") {
			rows.Close()
			return errors.New("invalid stored file path")
		}
		known[path] = id
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for path, id := range known {
		if _, e := os.Stat(filepath.Join(s.dir, "files", path)); os.IsNotExist(e) {
			if _, e = s.db.Exec("DELETE FROM items WHERE id=?", id); e != nil {
				return e
			}
			delete(known, path)
		} else if e != nil {
			return e
		}
	}
	for _, sub := range []string{"files", "tmp"} {
		entries, e := os.ReadDir(filepath.Join(s.dir, sub))
		if e != nil {
			return e
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if sub == "files" && known[entry.Name()] != "" {
				continue
			}
			if err = os.Remove(filepath.Join(s.dir, sub, entry.Name())); err != nil {
				return fmt.Errorf("recover abandoned storage: %w", err)
			}
		}
	}
	return nil
}
