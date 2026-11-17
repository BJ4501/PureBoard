# syntax=docker/dockerfile:1
FROM node:22-alpine AS frontend
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY web/ ./
RUN npm run build

FROM golang:1.26.11-alpine AS backend
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY --from=frontend /src/internal/web/dist ./internal/web/dist
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/pureboard ./cmd/pureboard

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata \
    && mkdir -p /data \
    && chown 65532:65532 /data
COPY --from=backend /out/pureboard /usr/local/bin/pureboard
USER 65532:65532
WORKDIR /data
ENV PUREBOARD_ADDR=:8080 PUREBOARD_DATA_DIR=/data
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/pureboard", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/pureboard"]
