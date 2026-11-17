package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/pureboard/pureboard/internal/app"
	"github.com/pureboard/pureboard/internal/web"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		addr := os.Getenv("PUREBOARD_ADDR")
		if addr == "" {
			addr = ":8080"
		}
		if err := app.Healthcheck(addr); err != nil {
			slog.Error("healthcheck failed", "error", err)
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		slog.Error("PureBoard stopped", "error", err)
		os.Exit(1)
	}
}
func run() error {
	config, err := app.LoadConfig()
	if err != nil {
		return err
	}
	service, err := app.New(config, web.Assets())
	if err != nil {
		return err
	}
	defer service.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	server := &http.Server{Addr: config.Addr, Handler: service, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 32 << 10}
	cleanupDone := make(chan struct{})
	go func() { defer close(cleanupDone); service.RunCleanup(ctx) }()
	errCh := make(chan error, 1)
	go func() { slog.Info("PureBoard listening", "address", config.Addr); errCh <- server.ListenAndServe() }()
	select {
	case err = <-errCh:
		stop()
		<-cleanupDone
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err = server.Shutdown(shutdownCtx); err != nil {
			server.Close()
		}
		<-cleanupDone
		return err
	}
}
