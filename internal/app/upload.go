package app

import (
	"context"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	_ "golang.org/x/image/webp"
)

var ErrTooLarge = errors.New("文件超过单文件大小限制")

type upload struct {
	s                      *Store
	file                   *os.File
	name                   string
	reserved, written, max int64
	done                   bool
	ctx                    context.Context
}

func (s *Store) beginUpload(ctx context.Context, max int64) (*upload, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.used+s.reserved >= s.maxTotal {
		return nil, ErrCapacity
	}
	file, err := os.CreateTemp(filepath.Join(s.dir, "tmp"), "upload-")
	if err != nil {
		return nil, err
	}
	name := filepath.Base(file.Name())
	s.uploads[name] = true
	return &upload{s: s, file: file, name: name, max: max, ctx: ctx}, nil
}
func (u *upload) Write(b []byte) (int, error) {
	if err := u.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(b)) > u.max-u.written {
		return 0, ErrTooLarge
	}
	u.s.mu.Lock()
	if int64(len(b)) > u.s.maxTotal-u.s.used-u.s.reserved {
		u.s.mu.Unlock()
		return 0, ErrCapacity
	}
	u.s.reserved += int64(len(b))
	u.reserved += int64(len(b))
	u.s.mu.Unlock()
	n, err := u.file.Write(b)
	u.written += int64(n)
	return n, err
}
func (u *upload) abort() {
	if u.done {
		return
	}
	u.file.Close()
	os.Remove(u.file.Name())
	u.s.mu.Lock()
	u.s.reserved -= u.reserved
	delete(u.s.uploads, u.name)
	u.s.mu.Unlock()
	u.done = true
}
func (u *upload) commit(name string, pin bool) (Item, error) {
	if err := u.ctx.Err(); err != nil {
		return Item{}, err
	}
	if err := u.file.Sync(); err != nil {
		return Item{}, err
	}
	if _, err := u.file.Seek(0, io.SeekStart); err != nil {
		return Item{}, err
	}
	head := make([]byte, 512)
	n, err := u.file.Read(head)
	if err != nil && err != io.EOF {
		return Item{}, err
	}
	mime := http.DetectContentType(head[:n])
	kind := "file"
	if strings.HasPrefix(mime, "image/") {
		if _, err = u.file.Seek(0, io.SeekStart); err != nil {
			return Item{}, err
		}
		config, format, e := image.DecodeConfig(io.LimitReader(u.file, 1<<20))
		allowed := format == "png" || format == "jpeg" || format == "gif" || format == "webp"
		if e == nil && allowed && config.Width > 0 && config.Height > 0 && config.Width <= 32768 && config.Height <= 32768 && int64(config.Width)*int64(config.Height) <= 40000000 {
			kind = "image"
		}
	}
	if err = u.file.Close(); err != nil {
		return Item{}, err
	}
	u.s.mu.Lock()
	defer u.s.mu.Unlock()
	if err = u.ctx.Err(); err != nil {
		return Item{}, err
	}
	id := randomID()
	dest := filepath.Join(u.s.dir, "files", id)
	if err = os.Rename(u.file.Name(), dest); err != nil {
		return Item{}, err
	}
	now := u.s.now()
	item, err := u.s.insertLocked(Item{ID: id, Type: kind, Name: name, Size: u.written, MIME: mime, path: id, CreatedAt: now, LastUsedAt: now, Pinned: pin})
	if err != nil {
		os.Remove(dest)
		return Item{}, err
	}
	u.s.reserved -= u.reserved
	delete(u.s.uploads, u.name)
	u.done = true
	return item, nil
}
