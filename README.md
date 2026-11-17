# PureBoard

一个部署在自己服务器上的轻量文件中转站。电脑 A 上传文本、图片和文件，电脑 B 登录同一网页后即可复制或下载。前端采用 Preact、TypeScript、Tailwind CSS，后端采用 Go，使用 SQLite 和服务器本地磁盘保存数据。

## 功能

- 一个共享密码，多台设备共享内容和操作权限。
- 文本发布与复制，图片拖拽/粘贴及预览，多文件上传、进度与下载。
- 搜索、类型筛选、排序、网格/列表视图与手机布局。
- 默认单文件 1 GiB、总容量 10 GiB，均可配置。
- 默认闲置 7 天自动清理；文本、图片和文件均可单独设为永久保留。
- 每 5 秒更新可见页面的列表，切回页面立即刷新；未变化时使用 ETag 减少传输，长文本按需加载。
- 一个应用容器，前端资源嵌入 Go 程序；无需单独部署数据库或 Node.js 服务。

## Docker Compose 部署

准备 Docker Engine/Desktop 和 Docker Compose。从项目目录运行：

```sh
cp .env.example .env
chmod 600 .env
# 编辑 .env，设置 PUREBOARD_PASSWORD，使用 12–72 字节的独立密码。
docker compose up -d --build
docker compose ps
```

打开 `http://服务器IP:8080`。配置和内容保存在 `pureboard-data` 命名卷，重建或更新容器不会删除内容。不要运行 `docker compose down -v`，除非确实要删除数据。

初次构建会下载依赖和基础镜像。应用以 UID/GID `65532:65532` 运行，根文件系统只读。若将命名卷改为宿主机目录，请先确保该目录允许此用户读写。

### 公网 HTTPS

使用现有 Nginx、Caddy 或其他反向代理时，将其上游指向应用的 8080 端口，在 `.env` 中设置：

```dotenv
PUREBOARD_BIND_ADDRESS=127.0.0.1
PUREBOARD_SECURE_COOKIE=true
PUREBOARD_PUBLIC_URL=https://board.example.com
```

若反向代理运行在另一个容器，建议加入同一 Docker 网络并连接 `pureboard:8080`，移除应用的宿主机端口映射。代理应保留原始 Host，允许至少 1 GiB 加上 multipart 开销的请求体，并为大文件提供足够的上传超时。应用不依赖客户端提供的转发 IP 来放宽鉴权。

也可以使用附带的 Caddy 配置。先将域名解析到服务器，映射 TCP 80/443，设置 `.env` 的 `PUREBOARD_DOMAIN=board.example.com`，然后执行：

```sh
docker compose -f compose.yaml -f compose.https.yaml up -d --build
```

此组合会关闭应用的直接 HTTP 端口，只通过 Caddy 提供 HTTPS，并自动申请证书。需要 Docker Compose 2.24.4 或更新版本。域名必须能够从公网访问服务器；内外网推荐使用同一 HTTPS 域名。

纯 HTTP 的内网模式仍能上传、下载与手动复制。浏览器可能限制 HTTP 页面的一键剪贴板访问，界面会提供手动复制入口。

## 保留规则

上传完成时开始计时。有效下载、成功复制文本、主动打开大图会刷新最后使用时间；列表轮询、缩略图加载、HEAD 请求不会刷新。永久保留的条目不会被自动清理；取消永久保留会从取消时重新计时。将天数设置为 0 可关闭自动清理。

期限在网页「空间设置」中更改，并保存到数据库。环境变量 `PUREBOARD_RETENTION_DAYS` 仅作为新数据库的初始值。缩短期限可能让现有内容立即到期，实际清理由后台扫描执行（默认每小时一次）。下载中的文件受到保护。

文件清理会释放磁盘空间；永久保留仍计入总容量，达到上限时拒绝新上传。它是临时中转站，请另外备份需要长期保存的内容。

## 配置

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PUREBOARD_PASSWORD` | 必填 | 共享密码，12–72 UTF-8 字节 |
| `PUREBOARD_PASSWORD_FILE` | 空 | 从文件读取密码，适用于 secrets；与 PASSWORD 互斥 |
| `PUREBOARD_ADDR` | `:8080` | 程序监听地址 |
| `PUREBOARD_DATA_DIR` | `./data` | SQLite、文件和临时目录 |
| `PUREBOARD_RETENTION_DAYS` | `7` | 新数据库初始闲置保留天数，0 关闭 |
| `PUREBOARD_MAX_FILE_BYTES` | `1073741824` | 单文件上限，1 GiB |
| `PUREBOARD_MAX_TOTAL_BYTES` | `10737418240` | 总容量，10 GiB |
| `PUREBOARD_SESSION_TTL` | `168h` | 登录有效期 |
| `PUREBOARD_CLEANUP_INTERVAL` | `1h` | 清理检查间隔 |
| `PUREBOARD_SECURE_COOKIE` | `false` | HTTPS 部署时设置 true |
| `PUREBOARD_PUBLIC_URL` | 空 | 外部站点 origin，例如 `https://board.example.com` |

应用启动时检查配置；未设置密码或参数无效会明确报错。修改密码后重启应用，现有会话失效，需要重新登录。任何应用重启都会使当前登录会话失效，内容不受影响。

使用密码文件时，自行在 Compose 挂载只读 secret 文件，清空 `PUREBOARD_PASSWORD` 并设置 `PUREBOARD_PASSWORD_FILE` 指向容器内的路径。不要将密码文件提交到 Git。

## 本地开发

需要 Go 1.26.11+、Node.js 22+ 和 npm。后端本地开发支持 Linux/macOS，Windows 可使用 Docker 或 WSL。

```sh
cd web
npm ci
npm run build
cd ..
export PUREBOARD_PASSWORD='your-own-long-password'
go run ./cmd/pureboard
```

前端开发服务器：在另一个终端执行 `cd web && npm run dev`。开发代理将 `/api` 转发到本地 Go 服务。开发配置详见 `web/vite.config.ts`。

```sh
make build      # 前端构建并嵌入，输出 bin/pureboard
make test       # TypeScript 检查和 Go 测试
make test-race  # 后端并发检测
make test-integration # 启动临时实例，验证 HTTP、定时清理、重启和配额（需 Python 3.10+）
```

集成检查使用临时密码、临时目录及本机随机端口，完成后停止服务并清理数据。若单独运行 `scripts/smoke.py`，请按其 `--help` 指定测试服务；它只删除自己创建的 SMOKE 条目，不修改全局设置。最新验收范围见 [docs/VALIDATION.md](docs/VALIDATION.md)。

`docs/ui-preview.html` 是可直接打开的独立 UI 样稿，内含示例数据，展示顶部分类、内容卡片和设置弹窗；运行中的应用只展示服务器上的真实内容。

## 备份、恢复与更新

SQLite 数据库应位于服务器本地文件系统，不要将运行中的数据库放在 NFS/SMB 共享目录，也不要让多个应用实例同时操作同一个数据目录。

最简单的一致性备份方法是短暂停止应用，再备份整个 `/data`（包含数据库及其 WAL/SHM 文件、上传文件）。示例使用 Linux/macOS shell，在项目根目录执行：

```sh
mkdir -p backups
docker compose stop pureboard
docker compose run --rm --no-deps --user 0 --cap-add DAC_OVERRIDE --entrypoint tar \
  -v "$(pwd)/backups:/backup" pureboard -czf /backup/pureboard-backup.tgz -C /data .
docker compose start pureboard
```

这里仅给一次性离线备份容器增加读取数据目录的权限；应用服务继续以非 root 用户运行。备份含全部文本和文件，请妥善保存。

恢复时停止应用，将备份解压到空的数据卷中，修正目录属主为 `65532:65532`，再启动应用。不要将旧备份直接覆盖到正在运行的数据库上。

更新代码后执行 `docker compose up -d --build`。采用 Caddy 的部署需始终带上两个 `-f` 参数。

## 设计说明

登录后才能访问列表、文本、图片预览或下载。上传内容使用随机存储名，HTML/SVG 等附件不会以同源可执行内容直接预览。会话使用 HttpOnly Cookie；更改请求校验 CSRF，登录限速，文件大小和总容量由服务端执行。上传中断的临时文件会回收，启动时处理未完成的文件操作。

本版本支持单中心服务器，采用普通流式上传。网络中断后需重新上传当前文件；数 GB 文件的分片断点续传可在后续版本扩展。

接口说明见 [docs/API.md](docs/API.md)。
