.PHONY: build frontend test test-race test-integration clean

web/node_modules/.package-lock.json: web/package.json web/package-lock.json
	cd web && npm ci

frontend: web/node_modules/.package-lock.json
	cd web && npm run build

build: frontend
	mkdir -p bin
	CGO_ENABLED=0 go build -trimpath -o bin/pureboard ./cmd/pureboard

test: web/node_modules/.package-lock.json
	cd web && npm run format:check
	cd web && npm run typecheck
	go test ./...

test-race:
	go test -race ./...

test-integration: build
	python3 scripts/lifecycle.py --binary bin/pureboard

clean:
	rm -rf bin internal/web/dist/assets internal/web/dist/index.html
