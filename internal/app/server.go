package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"
)

type Server struct {
	Store             *Store
	config            Config
	auth              *auth
	assets            fs.FS
	uploadSlots       chan struct{}
	handler           http.Handler
	log               *slog.Logger
	jsonReadTimeout   time.Duration
	uploadIdleTimeout time.Duration
}

func New(c Config, assets fs.FS) (*Server, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	a, err := newAuth(c)
	if err != nil {
		return nil, err
	}
	store, err := OpenStore(c)
	if err != nil {
		return nil, err
	}
	c.Password = ""
	s := &Server{Store: store, config: c, auth: a, assets: assets, uploadSlots: make(chan struct{}, 3), log: slog.Default(), jsonReadTimeout: 15 * time.Second, uploadIdleTimeout: 60 * time.Second}
	s.handler = s.routes()
	return s, nil
}
func (s *Server) Close() error                                     { return s.Store.Close() }
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.handler.ServeHTTP(w, r) }
func (s *Server) RunCleanup(ctx context.Context) {
	sweep := func() {
		if err := s.Store.Cleanup(ctx); err != nil && !errors.Is(err, context.Canceled) {
			s.log.Error("storage cleanup failed", "error", err)
		}
		s.auth.clean()
	}
	sweep()
	timer := time.NewTicker(s.config.CleanupInterval)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			sweep()
		}
	}
}
func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := s.Store.db.PingContext(ctx); err != nil {
			writeError(w, 503, "服务暂不可用")
			return
		}
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /api/session", s.getSession)
	mux.HandleFunc("POST /api/login", s.login)
	mux.HandleFunc("POST /api/logout", s.protect(func(w http.ResponseWriter, r *http.Request) { s.auth.logout(w, r); w.WriteHeader(http.StatusNoContent) }))
	mux.HandleFunc("GET /api/items", s.protect(s.list))
	mux.HandleFunc("GET /api/items/{id}", s.protect(s.detail))
	mux.HandleFunc("POST /api/texts", s.protect(s.addText))
	mux.HandleFunc("POST /api/files", s.protect(s.upload))
	mux.HandleFunc("PATCH /api/items/{id}", s.protect(s.pin))
	mux.HandleFunc("DELETE /api/items/{id}", s.protect(s.delete))
	mux.HandleFunc("POST /api/items/{id}/use", s.protect(s.use))
	mux.HandleFunc("GET /api/items/{id}/preview", s.protect(s.preview))
	mux.HandleFunc("GET /api/items/{id}/download", s.protect(s.download))
	mux.HandleFunc("GET /api/settings", s.protect(func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, s.Store.Settings()) }))
	mux.HandleFunc("PUT /api/settings", s.protect(s.settings))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.auth.lookup(r); !ok {
			writeError(w, 401, "请先输入访问密码")
			return
		}
		writeError(w, 404, "接口不存在")
	})
	mux.HandleFunc("/", s.serveAssets)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		defer func() {
			if recovered := recover(); recovered != nil {
				s.log.Error("request panic")
				writeError(w, 500, "服务器内部错误")
			}
		}()
		mux.ServeHTTP(w, r)
	})
}
func (s *Server) protect(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		session, ok := s.auth.lookup(r)
		if !ok {
			writeError(w, 401, "请先输入访问密码")
			return
		}
		if r.URL.Path != "/api/logout" {
			_, entry, ok := s.readLoginAttempt(w, r)
			if !ok {
				return
			}
			if entry.banned(s.auth.now()) {
				s.writeLoginBlock(w, entry)
				return
			}
		}
		if r.Method != "GET" && r.Method != "HEAD" && !s.auth.csrfOK(r, session) {
			writeError(w, 403, "请求验证失败，请刷新页面后重试")
			return
		}
		next(w, r)
	}
}
func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(value)
}
func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
func (s *Server) error(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrNotFound):
		writeError(w, 404, err.Error())
	case errors.Is(err, ErrCapacity):
		writeError(w, 507, err.Error())
	case errors.Is(err, ErrBusy):
		writeError(w, 409, err.Error())
	case errors.Is(err, ErrTooLarge):
		writeError(w, 413, err.Error())
	case errors.Is(err, context.Canceled):
		writeError(w, 408, "请求已取消")
	default:
		s.log.Error("storage operation failed", "error", err)
		writeError(w, 500, "服务器处理失败，请稍后重试")
	}
}
func (s *Server) decodeJSON(w http.ResponseWriter, r *http.Request, dst any, max int64) bool {
	controller := http.NewResponseController(w)
	controller.SetReadDeadline(time.Now().Add(s.jsonReadTimeout))
	defer controller.SetReadDeadline(time.Time{})
	content, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || content != "application/json" {
		writeError(w, 415, "请求必须使用 JSON 格式")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err = dec.Decode(dst); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, 413, "请求内容过大")
		} else if readTimedOut(err) {
			writeError(w, 408, "请求读取超时，请重试")
		} else {
			writeError(w, 400, "请求内容无效")
		}
		return false
	}
	var extra any
	if err = dec.Decode(&extra); err != io.EOF {
		if readTimedOut(err) {
			writeError(w, 408, "请求读取超时，请重试")
		} else {
			writeError(w, 400, "请求只能包含一个 JSON 对象")
		}
		return false
	}
	return true
}
func (s *Server) getSession(w http.ResponseWriter, r *http.Request) {
	_, entry, ok := s.readLoginAttempt(w, r)
	if !ok {
		return
	}
	session, ok := s.auth.lookup(r)
	if !ok || entry.banned(s.auth.now()) {
		payload := map[string]any{"authenticated": false}
		if entry.blocked(s.auth.now()) {
			for key, value := range s.loginBlockPayload(entry) {
				payload[key] = value
			}
		}
		writeJSON(w, 200, payload)
		return
	}
	writeJSON(w, 200, map[string]any{"authenticated": true, "csrf_token": session.csrf})
}
func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	if !s.auth.validOrigin(r) {
		writeError(w, 403, "请求来源无效")
		return
	}
	ip, entry, ok := s.readLoginAttempt(w, r)
	if !ok {
		return
	}
	if entry.blocked(s.auth.now()) {
		s.writeLoginBlock(w, entry)
		return
	}
	if !s.auth.allowLogin(ip) {
		w.Header().Set("Retry-After", "60")
		writeError(w, 429, "登录请求过于频繁，请一分钟后重试")
		return
	}
	var input struct {
		Password string `json:"password"`
	}
	if !s.decodeJSON(w, r, &input, 4096) {
		return
	}
	correct := len(input.Password) <= 72 && bcrypt.CompareHashAndPassword(s.auth.hash, []byte(input.Password)) == nil
	entry, err := s.Store.RecordLoginResult(ip, correct, s.auth.now())
	if err != nil {
		s.error(w, err)
		return
	}
	if entry.blocked(s.auth.now()) {
		s.writeLoginBlock(w, entry)
		return
	}
	if !correct {
		writeError(w, 401, "访问密码不正确")
		return
	}
	session := s.auth.start(w, r)
	writeJSON(w, 200, map[string]any{"authenticated": true, "csrf_token": session.csrf})
}

func (s *Server) readLoginAttempt(w http.ResponseWriter, r *http.Request) (string, loginAttempt, bool) {
	ip, err := s.auth.clientIP(r)
	if err != nil {
		writeError(w, 400, "无法识别客户端 IP")
		return "", loginAttempt{}, false
	}
	entry, err := s.Store.LoginAttempt(ip)
	if err != nil {
		s.error(w, err)
		return "", loginAttempt{}, false
	}
	return ip, entry, true
}

func (s *Server) loginBlockPayload(entry loginAttempt) map[string]any {
	message := "密码连续输错已达 5 次，当前 IP 冷却 3 分钟。"
	if entry.Failures >= 15 {
		message = "密码连续输错已达 15 次，当前 IP 已封禁 30 天。"
	} else if entry.Failures >= 10 {
		message = "密码连续输错已达 10 次，当前 IP 已封禁 48 小时。"
	}
	remaining := entry.BlockedUntil.Sub(s.auth.now())
	seconds := max(1, int((remaining+time.Second-1)/time.Second))
	return map[string]any{"error": message, "retry_after": seconds, "blocked_until": entry.BlockedUntil, "failed_attempts": entry.Failures}
}

func (s *Server) writeLoginBlock(w http.ResponseWriter, entry loginAttempt) {
	payload := s.loginBlockPayload(entry)
	w.Header().Set("Retry-After", strconv.Itoa(payload["retry_after"].(int)))
	writeJSON(w, http.StatusTooManyRequests, payload)
}
func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	o := ListOptions{Type: q.Get("type"), Query: q.Get("q"), Sort: q.Get("sort"), Limit: 60}
	if o.Type != "" && o.Type != "all" && o.Type != "text" && o.Type != "image" && o.Type != "file" && o.Type != "pinned" {
		writeError(w, 400, "无效的内容类型")
		return
	}
	if o.Sort != "" && o.Sort != "newest" && o.Sort != "oldest" && o.Sort != "name" && o.Sort != "size" {
		writeError(w, 400, "无效的排序方式")
		return
	}
	if utf8.RuneCountInString(o.Query) > 255 {
		writeError(w, 400, "搜索词过长")
		return
	}
	for key, dst := range map[string]*int{"limit": &o.Limit, "offset": &o.Offset} {
		if value := q.Get(key); value != "" {
			n, e := strconv.Atoi(value)
			if e != nil || n < 0 {
				writeError(w, 400, "无效的分页参数")
				return
			}
			*dst = n
		}
	}
	if o.Limit < 1 || o.Limit > 200 {
		writeError(w, 400, "每页数量必须是 1–200")
		return
	}
	result, err := s.Store.List(o)
	if err != nil {
		s.error(w, err)
		return
	}
	result.MaxFileBytes = s.config.MaxFileBytes
	body, err := json.Marshal(result)
	if err != nil {
		s.error(w, err)
		return
	}
	etag := `"` + tokenHash(string(body)) + `"`
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	w.Write(body)
}
func cleanName(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	name = path.Base(name)
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if name == "." || name == "/" || name == "" {
		name = "未命名文件"
	}
	chars := []rune(name)
	if len(chars) > 255 {
		name = string(chars[:255])
	}
	return name
}

func (s *Server) detail(w http.ResponseWriter, r *http.Request) {
	item, err := s.Store.Get(r.PathValue("id"))
	if err != nil {
		s.error(w, err)
		return
	}
	writeJSON(w, 200, item)
}
func (s *Server) addText(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Text   string `json:"text"`
		Name   string `json:"name"`
		Pinned bool   `json:"pinned"`
	}
	if !s.decodeJSON(w, r, &input, 7<<20) {
		return
	}
	if len(input.Text) > 1<<20 {
		writeError(w, 413, "文本不能超过 1 MiB")
		return
	}
	if strings.TrimSpace(input.Text) == "" {
		writeError(w, 400, "请先输入文本")
		return
	}
	if !utf8.ValidString(input.Text) || !utf8.ValidString(input.Name) || utf8.RuneCountInString(input.Name) > 255 {
		writeError(w, 400, "文本或标题格式无效")
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		name = strings.Split(strings.TrimSpace(input.Text), "\n")[0]
		chars := []rune(name)
		if len(chars) > 60 {
			name = string(chars[:60])
		}
	}
	item, err := s.Store.AddText(name, input.Text, input.Pinned)
	if err != nil {
		s.error(w, err)
		return
	}
	writeJSON(w, 201, item)
}
func (s *Server) upload(w http.ResponseWriter, r *http.Request) {
	select {
	case s.uploadSlots <- struct{}{}:
		defer func() { <-s.uploadSlots }()
	default:
		w.Header().Set("Retry-After", "3")
		writeError(w, 429, "同时上传的文件过多，请稍后重试")
		return
	}
	pin := false
	if raw := r.URL.Query().Get("pinned"); raw != "" {
		if raw != "true" && raw != "false" {
			writeError(w, 400, "无效的保留选项")
			return
		}
		pin = raw == "true"
	}
	r.Body = http.MaxBytesReader(w, r.Body, s.config.MaxFileBytes+(1<<20))
	controller := http.NewResponseController(w)
	r.Body = &idleBody{ReadCloser: r.Body, controller: controller, idle: s.uploadIdleTimeout}
	defer controller.SetReadDeadline(time.Time{})
	reader, err := r.MultipartReader()
	if err != nil {
		writeError(w, 400, "上传请求必须包含文件")
		return
	}
	part, err := reader.NextPart()
	if err != nil {
		writeError(w, 400, "上传请求缺少文件")
		return
	}
	if part.FormName() != "file" || part.FileName() == "" {
		writeError(w, 400, "上传请求需要一个 file 字段")
		return
	}
	name := cleanName(part.FileName())
	u, err := s.Store.beginUpload(r.Context(), s.config.MaxFileBytes)
	if err != nil {
		s.error(w, err)
		return
	}
	defer u.abort()
	if _, err = io.CopyBuffer(u, part, make([]byte, 64<<10)); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) || errors.Is(err, ErrTooLarge) {
			s.error(w, ErrTooLarge)
		} else if errors.Is(err, ErrCapacity) {
			s.error(w, err)
		} else if readTimedOut(err) {
			writeError(w, 408, "上传长时间没有收到数据，请重新上传")
		} else {
			writeError(w, 400, "上传未完成，请重新上传")
		}
		return
	}
	part.Close()
	if _, err = reader.NextPart(); err != io.EOF {
		writeError(w, 400, "每次请求只能上传一个完整文件")
		return
	}
	item, err := u.commit(name, pin)
	if err != nil {
		s.error(w, err)
		return
	}
	writeJSON(w, 201, item)
}
func (s *Server) pin(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Pinned *bool `json:"pinned"`
	}
	if !s.decodeJSON(w, r, &input, 1024) {
		return
	}
	if input.Pinned == nil {
		writeError(w, 400, "缺少保留选项")
		return
	}
	item, err := s.Store.Pin(r.PathValue("id"), *input.Pinned)
	if err != nil {
		s.error(w, err)
		return
	}
	writeJSON(w, 200, item)
}
func (s *Server) delete(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.Delete(r.PathValue("id")); err != nil {
		s.error(w, err)
		return
	}
	w.WriteHeader(204)
}
func (s *Server) use(w http.ResponseWriter, r *http.Request) {
	item, err := s.Store.Use(r.PathValue("id"))
	if err != nil {
		s.error(w, err)
		return
	}
	writeJSON(w, 200, item)
}
func (s *Server) settings(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Version       string `json:"version"`
		RetentionDays *int   `json:"retention_days"`
	}
	if !s.decodeJSON(w, r, &input, 1024) {
		return
	}
	if input.RetentionDays == nil || *input.RetentionDays < 0 || *input.RetentionDays > 3650 {
		writeError(w, 400, "自动清理期限必须是 0–3650 天")
		return
	}
	current, err := s.Store.SetRetention(*input.RetentionDays, input.Version)
	if err != nil {
		if err == errSettingsConflict {
			writeJSON(w, 409, map[string]any{"error": err.Error(), "settings": current})
			return
		}
		s.error(w, err)
		return
	}
	writeJSON(w, 200, current)
}

type idleBody struct {
	io.ReadCloser
	controller *http.ResponseController
	idle       time.Duration
}

func readTimedOut(err error) bool {
	var timeout net.Error
	return errors.As(err, &timeout) && timeout.Timeout()
}

func (b *idleBody) Read(p []byte) (int, error) {
	b.controller.SetReadDeadline(time.Now().Add(b.idle))
	return b.ReadCloser.Read(p)
}
func (s *Server) preview(w http.ResponseWriter, r *http.Request) {
	item, file, release, err := s.Store.Acquire(r.PathValue("id"), false)
	if err != nil {
		s.error(w, err)
		return
	}
	defer release()
	if item.Type != "image" || file == nil {
		writeError(w, 415, "该文件不支持图片预览")
		return
	}
	w.Header().Set("Content-Type", item.MIME)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": item.Name}))
	http.ServeContent(w, r, item.Name, item.CreatedAt, file)
}

type activityWriter struct {
	http.ResponseWriter
	s    *Store
	id   string
	once bool
	err  error
}

func (w *activityWriter) WriteHeader(code int) {
	if w.once {
		return
	}
	w.once = true
	if code == 200 || code == 206 {
		_, w.err = w.s.Use(w.id)
		if w.err != nil {
			w.Header().Del("Content-Length")
			w.Header().Del("Content-Range")
			w.Header().Set("Content-Type", "application/json")
			w.ResponseWriter.WriteHeader(500)
			io.WriteString(w.ResponseWriter, `{"error":"无法记录文件使用时间"}`)
			return
		}
	}
	w.ResponseWriter.WriteHeader(code)
}
func (w *activityWriter) Write(b []byte) (int, error) {
	if !w.once {
		w.WriteHeader(200)
	}
	if w.err != nil {
		return 0, w.err
	}
	return w.ResponseWriter.Write(b)
}
func (s *Server) download(w http.ResponseWriter, r *http.Request) {
	item, file, release, err := s.Store.Acquire(r.PathValue("id"), false)
	if err != nil {
		s.error(w, err)
		return
	}
	defer release()
	name := item.Name
	if item.Type == "text" && !strings.HasSuffix(strings.ToLower(name), ".txt") {
		name += ".txt"
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	var output http.ResponseWriter = w
	if r.Method == "GET" {
		output = &activityWriter{ResponseWriter: w, s: s.Store, id: item.ID}
	}
	var content io.ReadSeeker = file
	if item.Type == "text" {
		content = strings.NewReader(item.Text)
	}
	http.ServeContent(output, r, name, item.CreatedAt, content)
}
func (s *Server) serveAssets(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		writeError(w, 405, "请求方法不支持")
		return
	}
	if s.assets == nil {
		writeError(w, 503, "前端尚未构建，请先执行 npm run build")
		return
	}
	name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if name == "" || name == "." {
		name = "index.html"
	}
	if strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	file, err := s.assets.Open(name)
	if err != nil {
		if strings.Contains(path.Base(name), ".") {
			http.NotFound(w, r)
			return
		}
		name = "index.html"
		file, err = s.assets.Open(name)
	}
	if err != nil {
		writeError(w, 503, "前端尚未构建，请先执行 npm run build")
		return
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || stat.IsDir() {
		http.NotFound(w, r)
		return
	}
	if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	if seeker, ok := file.(io.ReadSeeker); ok {
		http.ServeContent(w, r, name, time.Time{}, seeker)
	} else {
		content, e := io.ReadAll(file)
		if e != nil {
			http.Error(w, "Asset unavailable", 500)
			return
		}
		http.ServeContent(w, r, name, time.Time{}, strings.NewReader(string(content)))
	}
}

// Healthcheck supports a tiny production image without curl or a shell.
func Healthcheck(addr string) error {
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	if strings.HasPrefix(addr, "0.0.0.0:") {
		addr = "127.0.0.1:" + strings.TrimPrefix(addr, "0.0.0.0:")
	}
	client := http.Client{Timeout: 3 * time.Second}
	response, err := client.Get("http://" + addr + "/healthz")
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return fmt.Errorf("health status %d", response.StatusCode)
	}
	return nil
}
