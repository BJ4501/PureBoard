<p align="center">
  <img src="docs/images/logo.svg" alt="PureBoard Logo" width="104" height="104" />
</p>

<h1 align="center">PureBoard</h1>

<p align="center">
  <strong>你的私人文件中转站</strong><br />
  文本、图片和文件，一处上传，随处取用。
</p>

<p align="center">
  Go · Preact · TypeScript · Tailwind CSS · SQLite · Docker Compose
</p>

<p align="center">
  <a href="#界面预览">界面预览</a> ·
  <a href="#docker-compose-部署">Docker Compose 部署</a> ·
  <a href="#使用说明">使用说明</a> ·
  <a href="#公网访问">公网访问</a> ·
  <a href="docs/API.md">API 文档</a>
</p>

---

PureBoard 是一个开源、自托管的文件中转站。在一台电脑上传文本、图片或文件，再用另一台设备打开同一个网址即可取用。所有设备使用同一个共享密码，内容保存在你的服务器上。

## 界面预览

![PureBoard 桌面界面：文本、图片和文件集中展示，支持上传、复制、下载和永久保留](docs/images/screenshot-desktop.jpg)

<details>
<summary>查看深色手机界面和空间设置</summary>

### 手机端

<p align="center">
  <img src="docs/images/screenshot-mobile.jpg" alt="PureBoard 手机端深色列表界面，展示文本、图片和附件" width="320" />
</p>

### 空间设置

![PureBoard 空间设置：配置闲置清理天数、查看容量和访问权限](docs/images/screenshot-settings.jpg)

</details>

截图来自实际运行的 PureBoard，使用独立的演示数据。

## 功能特性

- **跨设备取用**。上传文件、直接粘贴图片、预览图片或一键复制文本。
- **查找和保留**。按类型筛选、搜索和排序，支持网格与列表。闲置内容默认保留 7 天，常用内容可以设为永久保留。
- **共享密码访问**。连续输错触发分级冷却与 IP 封禁，限制会跨重启保留。
- **单容器部署**。前端嵌入 Go 程序，SQLite 和文件保存在本地数据卷中。

## Docker Compose 部署

在安装 Docker 和 Docker Compose v2 的服务器上即可使用。GHCR 镜像公开提供，支持匿名拉取，预构建镜像适用于 `linux/amd64`。ARM64 等平台可在目标主机上[从源码构建](#从源码构建)。

### 快速部署

新建一个目录，将以下内容保存为 `compose.yaml`。

```yaml
services:
  pureboard:
    container_name: pureboard
    image: ghcr.io/bj4501/pureboard:0.1.0
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      PUREBOARD_PASSWORD: "CHANGE_ME"
    volumes:
      - pureboard-data:/data
    read_only: true
    tmpfs:
      - /tmp:size=32m,noexec,nosuid
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    stop_grace_period: 35s

volumes:
  pureboard-data:
```

将 `CHANGE_ME` 替换为自己的共享密码（**12～72 个 UTF-8 字节**）。如果密码包含 `$`，在 Compose 文件中用 `$$` 表示。需要更改访问端口时，修改 `8080:8080` 左侧的端口号。

在该目录执行以下命令。

```sh
chmod 600 compose.yaml
docker compose pull
docker compose up -d --wait
docker compose ps
```

默认容器名为 `pureboard`。容器状态为 `healthy` 后，在同一局域网的设备上打开 **`http://服务器IP:8080`**，输入共享密码即可使用。公网使用见[公网访问](#公网访问)。

启动失败时可以查看日志。

```sh
docker compose logs --tail=100 pureboard
```

默认配置如下。

| 默认设置       | 值       |
| -------------- | -------- |
| 访问端口       | `8080`   |
| 单文件大小上限 | `1 GiB`  |
| 空间总容量     | `10 GiB` |
| 闲置清理期限   | `7 天`   |
| 登录有效期     | `7 天`   |

文件、文本与空间设置都保存在 `pureboard-data` 命名卷中。在同一 Compose 项目下重建容器会继续使用该数据卷。`docker compose down -v` 会删除数据卷。

### NAS 数据目录权限

在飞牛 fnOS 等 NAS 上，如果将宿主机目录（例如 `./data:/data`）挂载到容器，启动时可能出现以下报错。

```text
PureBoard stopped error="mkdir /data/files: permission denied"
```

PureBoard 默认以非 root 用户 `65532:65532`（UID:GID）运行，挂载目录必须允许该用户读写。新建的默认命名卷会继承镜像内 `/data` 的属主和权限。

如果需要直接挂载 NAS 上的文件夹，可在 Compose 文件所在目录执行以下命令，将 PureBoard 专用的数据目录的属主设为 `65532:65532` 后重新启动。

```sh
docker compose stop pureboard
sudo mkdir -p ./data
sudo chown -R 65532:65532 ./data
sudo chmod 700 ./data
docker compose up -d --wait
```

将 `./data` 替换为实际挂载到 `/data` 的宿主机路径。已有数据时应保留原挂载目录，并在修改权限前停止容器。

如需保留 NAS 文件夹现有属主，可在 Compose 的 `pureboard` 服务下配置 `user: "1000:1000"`，将数字替换为实际拥有该目录读写权限的非 root UID/GID。确保目录及已有数据文件都可被指定用户读写。

使用仓库完整配置的部署，在上述 Compose 命令中保留原有的 `-f` 参数。

### 使用仓库中的完整 Compose 配置

需要通过 `.env` 管理参数，或使用附带的 Caddy 配置时，下载项目提供的完整模板。此方式需要 Git 和 Docker Compose **2.24.4 或更新版本**。

```sh
git clone https://github.com/BJ4501/PureBoard.git
cd PureBoard
cp .env.example .env
chmod 600 .env
```

打开 `.env`，填写 `PUREBOARD_PASSWORD`，按需调整其他参数。然后启动预构建镜像。

```sh
docker compose -f compose.yaml -f compose.ghcr.yaml pull
docker compose -f compose.yaml -f compose.ghcr.yaml up -d --wait
```

从快速部署迁移时请继续使用原有 Compose 项目名和数据卷，或先备份并恢复数据。

### 从源码构建

准备好上述仓库及 `.env` 后，使用默认 Compose 文件在目标主机构建。

```sh
docker compose up -d --build --wait
docker compose ps
```

## 使用说明

1. **登录空间**：在两台设备上打开同一个网址，输入共享密码。
2. **添加内容**：在文本框中粘贴文字并点击「添加文本」，或选择、拖拽文件上传；也可以直接粘贴图片。
3. **另一台设备取用**：复制文本、打开图片预览，或点击下载。列表会自动刷新，也可通过搜索和顶部分类查找内容。
4. **保留常用内容**：上传时勾选「永久保留」，或点击已有条目的图钉按钮。
5. **调整清理期限**：点击右上角「空间设置」，填写 1～3650 天的闲置期限，或关闭自动清理开关，然后保存。若其他设备已修改规则，请核对最新设置后再提交。

纯 HTTP 内网模式支持上传、下载和手动复制。浏览器可能限制 HTTP 页面的剪贴板权限，界面会提供手动复制入口。

### 自动清理如何计时

上传完成时开始计时。有效下载、成功复制文本、主动打开大图会刷新最后使用时间；列表刷新、缩略图加载和 HEAD 请求不会延长保留时间。

- 永久保留的条目不会自动清理，但仍占用空间容量。
- 取消永久保留后，从取消时重新计时。
- 网页中的期限设置保存在数据库中；环境变量只决定新数据库的初始值。
- 缩短期限可能使已有内容提前到期，后台默认每小时扫描一次，正在下载的文件受到保护。
- 达到容量上限后拒绝新上传，需要删除内容或提高容量配置。

PureBoard 用于临时中转，需要长期保存的内容请另外备份。

## 公网访问

公网部署请使用 HTTPS。内外网推荐访问同一个 HTTPS 域名。

### 使用附带的 Caddy

先按[完整 Compose 配置](#使用仓库中的完整-compose-配置)准备仓库文件。将域名解析到服务器，并确保公网能访问 TCP `80` 和 `443`。在 `.env` 中设置域名。

```dotenv
PUREBOARD_DOMAIN=board.example.com
```

使用 GHCR 镜像时，按以下顺序加载三个 Compose 文件。

```sh
docker compose -f compose.yaml -f compose.ghcr.yaml -f compose.https.yaml pull
docker compose -f compose.yaml -f compose.ghcr.yaml -f compose.https.yaml up -d --wait
```

从源码构建时，使用基础配置和 Caddy 配置。

```sh
docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
```

启动后打开 **`https://board.example.com`**，将域名替换为你的实际配置。Caddy 负责申请证书并转发请求，应用的 `8080` 端口会从宿主机映射中移除。

默认代理子网为 `172.30.87.0/24`，Caddy 地址为 `172.30.87.2`，应用地址为 `172.30.87.3`。若与已有网络冲突，同时修改 `.env` 中的 `PUREBOARD_PROXY_SUBNET`、`PUREBOARD_CADDY_IP`、`PUREBOARD_APP_IP`，确保两个地址位于新子网内。

### 使用已有反向代理

将 Nginx、Caddy 等宿主机代理的上游指向应用的 `8080` 端口。使用仓库中的完整配置时，在 `.env` 中设置以下参数。

```dotenv
PUREBOARD_BIND_ADDRESS=127.0.0.1
PUREBOARD_SECURE_COOKIE=true
PUREBOARD_PUBLIC_URL=https://board.example.com
```

使用快速部署的单文件配置时，将 `ports` 改为 `"127.0.0.1:8080:8080"`，在 `environment` 中添加 `PUREBOARD_SECURE_COOKIE: "true"` 和 `PUREBOARD_PUBLIC_URL: "https://board.example.com"`。

还需设置 **`PUREBOARD_TRUSTED_PROXIES`**，填写应用实际看到的受控代理 IP 或 CIDR，多个值用逗号分隔。代理应正确设置 `X-Forwarded-For` 并保留原始 Host；请求体上限和上传超时应满足大文件传输，1 GiB 文件还需预留 multipart 开销。

默认不信任转发头，直接使用连接来源 IP；遗漏可信代理配置，会把代理后的用户算作同一 IP。只信任受控代理的地址，不要填写所有 IP 或整个内网。宿主机上的代理连接 Docker 中的应用时，应用看到的来源通常是网桥地址，应按实际连接来源填写；`127.0.0.1` 仅适用于确实通过回环连接的代理。

如果代理位于另一个容器，建议让它与应用加入同一 Docker 网络，连接 `pureboard:8080`，并移除应用的宿主机端口映射。

## 配置参考

使用快速部署时，在 `compose.yaml` 的 `environment` 中添加需要调整的应用环境变量，端口和镜像标签则在 `ports`、`image` 中修改。下表为仓库完整 Compose 配置支持的变量，完整示例见 [.env.example](.env.example)。

| 环境变量                     | 默认值        | 说明                                            |
| ---------------------------- | ------------- | ----------------------------------------------- |
| `PUREBOARD_PASSWORD`         | 必填          | 共享密码，12–72 UTF-8 字节                      |
| `PUREBOARD_BIND_ADDRESS`     | `0.0.0.0`     | Compose 宿主机绑定地址                          |
| `PUREBOARD_PORT`             | `8080`        | Compose 宿主机访问端口                          |
| `PUREBOARD_IMAGE_TAG`        | `0.1.0`       | GHCR 部署使用的镜像标签                          |
| `PUREBOARD_RETENTION_DAYS`   | `7`           | 新数据库初始闲置天数，`0` 关闭清理              |
| `PUREBOARD_MAX_FILE_BYTES`   | `1073741824`  | 单文件上限，默认 1 GiB                          |
| `PUREBOARD_MAX_TOTAL_BYTES`  | `10737418240` | 空间总容量，默认 10 GiB                         |
| `PUREBOARD_SESSION_TTL`      | `168h`        | 登录有效期                                      |
| `PUREBOARD_CLEANUP_INTERVAL` | `1h`          | 后台清理检查间隔                                |
| `PUREBOARD_SECURE_COOKIE`    | `false`       | HTTPS 部署设置为 `true`                         |
| `PUREBOARD_PUBLIC_URL`       | 空            | 外部站点 origin，如 `https://board.example.com` |
| `PUREBOARD_TRUSTED_PROXIES`  | 空            | 可信代理 IP/CIDR，逗号分隔                      |
| `PUREBOARD_DOMAIN`           | 空            | 附带 Caddy 部署使用的域名                       |

<details>
<summary>程序配置、密码文件与存储权限</summary>

直接运行 Go 程序时，还支持以下环境变量：

| 环境变量                  | 默认值   | 说明                                         |
| ------------------------- | -------- | -------------------------------------------- |
| `PUREBOARD_ADDR`          | `:8080`  | 程序监听地址；附带 Compose 固定为 `:8080`    |
| `PUREBOARD_DATA_DIR`      | `./data` | 数据目录；附带 Compose 固定为 `/data`        |
| `PUREBOARD_PASSWORD_FILE` | 空       | 从文件读取密码，与 `PUREBOARD_PASSWORD` 互斥 |

使用密码文件时，需要在 Compose 中挂载只读 secret 文件，清空 `PUREBOARD_PASSWORD`，并为容器配置 `PUREBOARD_PASSWORD_FILE`。不要将密码或密码文件提交到 Git。

应用以 UID/GID `65532:65532` 运行，容器根文件系统只读。将命名卷改为宿主机目录时，请确保该目录允许此用户读写。

修改 Compose 文件或 `.env` 中的密码后，重新运行对应部署方式的 `docker compose … up -d` 命令，让 Compose 用新配置重建容器。应用重启后需要重新登录，内容和封禁记录会保留。

</details>

## 登录安全

所有内容接口都需要登录，修改操作校验 CSRF。会话使用 HttpOnly Cookie；上传文件使用随机存储名，HTML/SVG 等附件不会作为同源可执行内容直接预览。

同一客户端 IP 的连续错误密码按以下规则累计：

| 连续错误次数 | 限制                                      |
| ------------ | ----------------------------------------- |
| 第 5 次      | 禁止再次登录 3 分钟，已有登录会话仍可使用 |
| 第 10 次     | IP 封禁 48 小时，禁止登录及访问共享内容   |
| 第 15 次     | IP 封禁 30 天，禁止登录及访问共享内容     |

限制到期后继续累计，**成功登录才清零**。限制期间的请求不计数，也不延长限制，即使密码正确也不能提前解除。达到 15 次后，到期仍输错会再次封禁 30 天。

计数与截止时间保存在 SQLite 中，重启不会解除。登录页显示等待时间与可重试时间；共用同一公网出口的设备会共用 IP 计数。

<details>
<summary>查看其他限制与代理识别规则</summary>

- IP 封禁会阻止既有会话访问共享内容；登录页面、健康检查和有效会话的退出操作仍可访问。
- 另有每 IP 每分钟 10 次、全站每分钟 60 次登录请求限速，用于控制密码校验开销；被限速拒绝的请求不累计密码错误。
- 只有连接来自 `PUREBOARD_TRUSTED_PROXIES` 时才解析转发头，从右向左识别第一个不受信任的节点。
- IPv4 与其 IPv6 映射写法视为同一地址，直接连接伪造转发头不能更换计数 IP。

接口返回值和完整规则见 [API 文档](docs/API.md#password-failures-and-ip-bans)。

</details>

## 更新与备份

### 更新或回滚 GHCR 镜像

从 [Releases](https://github.com/BJ4501/PureBoard/releases) 选定版本，切换版本前先备份数据。快速部署时修改 `compose.yaml` 中 `image` 的标签（例如 `ghcr.io/bj4501/pureboard:0.1.0`），然后运行以下命令。

```sh
docker compose pull
docker compose up -d --wait
```

使用仓库的完整 Compose 配置时，在 `.env` 中设置 `PUREBOARD_IMAGE_TAG`（例如 `PUREBOARD_IMAGE_TAG=0.1.0`），再运行以下命令。

```sh
docker compose -f compose.yaml -f compose.ghcr.yaml pull
docker compose -f compose.yaml -f compose.ghcr.yaml up -d --wait
```

使用附带 Caddy 时，两条命令都在 `compose.ghcr.yaml` 之后追加 `-f compose.https.yaml`。日常更新可固定版本，也可用 `latest` 跟随正式发布。回滚镜像时指定之前的版本标签，并在需要时恢复对应版本的数据备份。

### 更新源码构建

```sh
git pull --ff-only
docker compose up -d --build --wait
```

使用附带 Caddy 时，继续使用[公网访问](#公网访问)里的源码构建命令。更新、查看日志和停止服务时沿用启动时的 Compose 文件组合。

### 备份与恢复

SQLite 应位于服务器本地磁盘。不要把运行中的数据库放在 NFS/SMB 共享目录，也不要让多个应用实例操作同一数据目录。

备份时短暂停止应用，保存整个 `/data`，包括数据库、WAL/SHM 文件和上传文件。Linux/macOS 可在 Compose 文件所在目录使用以下命令。使用仓库完整配置并组合多个 Compose 文件时，每条命令需带上启动时使用的 `-f` 参数。

```sh
mkdir -p backups
backup_name="pureboard-$(date +%Y%m%d-%H%M%S).tgz"
docker compose stop pureboard
docker compose run --rm --no-deps --user 0 --cap-add DAC_OVERRIDE --entrypoint tar \
  -v "$(pwd)/backups:/backup" pureboard -czf "/backup/$backup_name" -C /data .
docker compose start pureboard
```

一次性备份容器使用额外权限读取数据，应用服务继续以非 root 用户运行。备份包含全部文本和文件，请妥善保存。

恢复时停止应用，将备份解压到空的数据卷，修正目录属主为 `65532:65532`，再启动。不要覆盖正在运行的数据库。

## 本地开发

需要 Go **1.26.11+**、Node.js **22+** 和 npm。后端支持 Linux/macOS，Windows 可通过 Docker 或 WSL 开发。

```sh
cd web
npm ci
npm run build
cd ..
export PUREBOARD_PASSWORD='your-own-long-password'
go run ./cmd/pureboard
```

开发前端时，在另一个终端运行：

```sh
cd web
npm run dev
```

Vite 会将 `/api` 请求代理到本机 Go 服务。前端使用 Prettier，配置明确启用分号，见 [web/.prettierrc.json](web/.prettierrc.json)。

| 命令                             | 用途                                        |
| -------------------------------- | ------------------------------------------- |
| `cd web && npm run format`       | 格式化前端代码                              |
| `cd web && npm run format:check` | 检查前端格式                                |
| `make build`                     | 构建前端并嵌入 Go，输出 `bin/pureboard`     |
| `make test`                      | 前端格式、TypeScript 与 Go 测试             |
| `make test-race`                 | 后端并发检测                                |
| `make test-integration`          | HTTP、清理、重启和配额验证，需 Python 3.10+ |

集成测试使用临时密码、临时数据目录和本机随机端口，结束后自动清理。单独运行 `scripts/smoke.py` 前请阅读 `--help`；它只删除自身创建的测试条目，不修改全局设置。

本版本面向单中心服务器，采用流式上传。网络中断后需要重新上传当前文件，尚未实现分片断点续传。

## 项目文档与反馈

- [API 文档](docs/API.md)：鉴权、内容管理、上传下载和设置接口。
- [验收记录](docs/VALIDATION.md)：功能、部署、安全策略及兼容性验证范围。
- [独立 UI 样稿](docs/ui-preview.html)：下载后可直接用浏览器打开，包含示例数据。
- [提交 Issue](https://github.com/BJ4501/PureBoard/issues)：报告问题或提出建议，附上部署方式、复现步骤和相关日志；请移除密码等敏感信息。
- [提交 Pull Request](https://github.com/BJ4501/PureBoard/pulls)：欢迎改进，前端改动请通过格式检查和构建。
