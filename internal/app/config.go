package app

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Addr, DataDir, Password, PublicURL string
	RetentionDays                      int
	MaxFileBytes, MaxTotalBytes        int64
	SessionTTL, CleanupInterval        time.Duration
	SecureCookie                       bool
	TrustedProxies                     []netip.Prefix
}

func LoadConfig() (Config, error) {
	c := Config{Addr: ":8080", DataDir: "./data", RetentionDays: 7, MaxFileBytes: 1 << 30, MaxTotalBytes: 10 << 30, SessionTTL: 168 * time.Hour, CleanupInterval: time.Hour}
	for key, dst := range map[string]*string{"ADDR": &c.Addr, "DATA_DIR": &c.DataDir, "PUBLIC_URL": &c.PublicURL, "PASSWORD": &c.Password} {
		if v, ok := os.LookupEnv("PUREBOARD_" + key); ok {
			*dst = v
		}
	}
	if file := os.Getenv("PUREBOARD_PASSWORD_FILE"); file != "" {
		if c.Password != "" {
			return c, errors.New("set only one of PUREBOARD_PASSWORD and PUREBOARD_PASSWORD_FILE")
		}
		b, err := os.ReadFile(file)
		if err != nil {
			return c, fmt.Errorf("read password file: %w", err)
		}
		c.Password = strings.TrimRight(string(b), "\r\n")
	}
	for key, dst := range map[string]*int64{"MAX_FILE_BYTES": &c.MaxFileBytes, "MAX_TOTAL_BYTES": &c.MaxTotalBytes} {
		if v, ok := os.LookupEnv("PUREBOARD_" + key); ok {
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil {
				return c, fmt.Errorf("invalid PUREBOARD_%s", key)
			}
			*dst = n
		}
	}
	if v, ok := os.LookupEnv("PUREBOARD_RETENTION_DAYS"); ok {
		n, err := strconv.Atoi(v)
		if err != nil {
			return c, errors.New("invalid PUREBOARD_RETENTION_DAYS")
		}
		c.RetentionDays = n
	}
	for key, dst := range map[string]*time.Duration{"SESSION_TTL": &c.SessionTTL, "CLEANUP_INTERVAL": &c.CleanupInterval} {
		if v, ok := os.LookupEnv("PUREBOARD_" + key); ok {
			d, err := time.ParseDuration(v)
			if err != nil {
				return c, fmt.Errorf("invalid PUREBOARD_%s", key)
			}
			*dst = d
		}
	}
	if v, ok := os.LookupEnv("PUREBOARD_SECURE_COOKIE"); ok {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return c, errors.New("invalid PUREBOARD_SECURE_COOKIE")
		}
		c.SecureCookie = b
	}
	if value := strings.TrimSpace(os.Getenv("PUREBOARD_TRUSTED_PROXIES")); value != "" {
		for _, value := range strings.Split(value, ",") {
			value = strings.TrimSpace(value)
			prefix, err := netip.ParsePrefix(value)
			if err != nil {
				addr, addrErr := netip.ParseAddr(value)
				if addrErr != nil || addr.Zone() != "" {
					return c, errors.New("PUREBOARD_TRUSTED_PROXIES must contain comma-separated IP addresses or CIDRs")
				}
				addr = addr.Unmap()
				prefix = netip.PrefixFrom(addr, addr.BitLen())
			}
			if prefix.Addr().Is4In6() {
				if prefix.Bits() < 96 {
					return c, errors.New("IPv4-mapped trusted proxy prefixes must be at least /96")
				}
				prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
			}
			c.TrustedProxies = append(c.TrustedProxies, prefix.Masked())
		}
	}
	return c, c.Validate()
}

func (c Config) Validate() error {
	for _, prefix := range c.TrustedProxies {
		if !prefix.IsValid() || prefix.Addr().Is4In6() {
			return errors.New("trusted proxies must be valid, normalized IP prefixes")
		}
	}
	if len(c.Password) < 12 || len(c.Password) > 72 {
		return errors.New("shared password must contain 12–72 UTF-8 bytes")
	}
	if strings.TrimSpace(c.DataDir) == "" {
		return errors.New("data directory is required")
	}
	if _, _, err := net.SplitHostPort(c.Addr); err != nil {
		return errors.New("PUREBOARD_ADDR must be host:port")
	}
	if c.RetentionDays < 0 || c.RetentionDays > 3650 {
		return errors.New("retention days must be 0–3650")
	}
	if c.MaxFileBytes < 1 || c.MaxFileBytes > 1<<40 || c.MaxTotalBytes < c.MaxFileBytes {
		return errors.New("file limit must be 1 byte–1 TiB; total limit must be at least the file limit")
	}
	if c.SessionTTL < time.Minute || c.SessionTTL > 365*24*time.Hour {
		return errors.New("session lifetime must be 1 minute–365 days")
	}
	if c.CleanupInterval < time.Second || c.CleanupInterval > 24*time.Hour {
		return errors.New("cleanup interval must be 1 second–24 hours")
	}
	if c.PublicURL != "" {
		u, err := url.Parse(c.PublicURL)
		if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") || (u.Scheme != "http" && u.Scheme != "https") {
			return errors.New("PUREBOARD_PUBLIC_URL must be an http(s) origin without a path")
		}
		if c.SecureCookie && u.Scheme != "https" {
			return errors.New("secure cookies require an HTTPS public URL")
		}
		if u.Scheme == "https" && !c.SecureCookie {
			return errors.New("HTTPS public URL requires PUREBOARD_SECURE_COOKIE=true")
		}
	}
	return nil
}
