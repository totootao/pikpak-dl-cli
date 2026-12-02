# PikPak Web 下载器

在原项目 `pikpak-dl-cli` 基础上新增的 Web 界面。复用原项目的核心下载引擎（扫描、转存、分段下载、GCID 校验、断点续传），提供浏览器操作入口。

**特性**
- 🌐 浏览器里粘贴分享链接 + 提取码即可下载
- 🔒 密码登录，登录状态保持 **180 天**（HMAC 签名 Cookie）
- 🎯 **同时只下载 1 个任务**（单任务串行）
- 🔑 PikPak 凭证在网页设置页配置：支持账号密码自动登录（推荐）或手动填 refresh_token，均不写死在代码里
- 📊 实时任务进度与运行日志
- 🖥️ 无需系统钥匙串 / 剪贴板 / 浏览器 OAuth，适合服务器、容器、无头环境

## 启动

需要 [Bun](https://bun.sh) 1.4+。

```bash
bun install
bun web/launch.ts
```

首次启动会随机生成 Web 登录密码并打印在终端。也可用环境变量指定：

| 环境变量 | 说明 | 默认值 |
|---|---|---|
| `WEB_PASSWORD` | Web 登录密码 | 首次随机生成 |
| `WEB_SECRET` | Cookie 签名密钥（改动会使所有登录失效） | 自动生成并保存 |
| `WEB_PORT` | 监听端口 | `7788` |
| `WEB_HOST` | 监听地址 | `0.0.0.0` |
| `WEB_OUTPUT` | 下载目录 | `~/Downloads/PikPak` |
| `WEB_STATE_DIR` | 状态/凭证目录 | `~/.pikpak-web/state` |

配置保存在 `~/.pikpak-web/config.json`（权限 0600）。

## 使用

1. **登录**：浏览器打开 `http://服务器IP:7788`，输入密码。
2. **配置凭证**：点右上角「设置」，两种方式二选一。

   **方式 A（推荐）：账号登录**
   填 PikPak 账号（邮箱）和密码，点「登录并自动配置」。由容器自己走你配置的代理完成登录、拿到 refresh_token 并由程序持续自动续期，**不用手工复制 token**。密码只在本次请求的内存中使用，不落盘、不写日志。若提示 `AccessProhibited`，说明容器出口仍是机房 IP，检查 `HTTP_PROXY` / `HTTPS_PROXY` 是否指向可用的住宅/家庭代理。

   **方式 B（备用）：手动填 refresh_token**
   - token **是一次性的**：用过、被网页自动轮换、或别的端登录挤掉都会作废，**不要复用旧串**。
   - 步骤：① 关掉其它已登录 PikPak 的窗口/App；② 新开无痕窗口打开 <https://mypikpak.com/drive>，**先退出登录再重新登录**（只刷新页面拿到的还是旧的失效值）；③ 登录后立刻在 F12 控制台执行
     `copy(JSON.parse(localStorage.getItem("credentials_YUMx5nI8ZU8Ap8pm")).refresh_token)`，用 `copy()` 一键复制整串，别手动选中长字符串；④ 立刻粘贴保存，成功后直接关闭无痕窗口，不要再点退出登录或打开该账号网页。
   - 也可以直接粘贴整段 `credentials_...` JSON，程序会自动提取 `refresh_token`。
   - 本程序固定用 PikPak **网页客户端**（client_id `YUMx5nI8ZU8Ap8pm`）刷新 token，与网页登录签发的凭证匹配。
   - 若提示 `invalid_grant`：说明这个 token 已被 PikPak 判定失效，只能重新登录拿全新的；复制时也要确保完整、无多余空格/换行，注意区分 `0/O`、`1/l`。
3. **下载**：回到主页，粘贴分享链接，点「开始下载」。支持三种写法：
   - 官方现行链接（提取码已拼在路径里）：`https://mypikpak.com/s/<分享ID>/<提取码>` —— 直接粘贴即可，无需另填提取码；
   - 旧式单段链接 `https://mypikpak.com/s/<分享ID>` + 单独的提取码；
   - 官方复制的整段分享文本（链接 + `提取码：xxxx`，多语言标注均可）。
   - 提取码可含 `-`、`_`；若链接自带码与文本标注的码不一致，会明确提示歧义而不会瞎猜。
4. **下载节奏（边扫边下）**：不会一次性把整个分享扫完才开始下载。程序按文件夹逐个推进：**扫描一个文件夹 → 下载这个文件夹里的文件 → 下完再递归扫描下一个文件夹**（含子文件夹）。所以任务列表里的文件数会随下载逐步增加，而不是一开始就是总数；这是正常的。
   - **省空间串行**：Web 版为小云盘做了严格的单文件串行——**转存一个 → 下载一个 → 立即删除这个云盘副本 → 再转存下一个**。同一时刻云盘里最多只有正在处理的那一份副本，不会预先批量转存把空间占满。因此日志里每个文件完成后会跟一条 `copy_released`（副本已清空），这是正常的腾空间行为；本地已下载的文件不受影响。
   - **主动清理（只留最近 1 份）**：容器启动后、以及每个文件下载完成后，会在后台异步跑一次云端清理（60 秒限频，不阻塞下载）：只保留**最近用到的 1 份**转存副本，其余用 `batchDelete` **永久删除**。删除按 id 实查确认——删前查一次、删后查一次，**只有确认文件已不在云端（`404/file_not_found`）才清账本**；服务端返回成功但文件仍在、或 captcha/网络无法判定时，一律保留待下次重试，绝不当成已删。只删本工具自己转存、且身份/名称/目录/指纹都核对一致的副本，绝不碰你自己存进网盘的文件。全链路日志形如 `[云端清理] … 删前实查 … batchDelete … 删后实查 … 完成`，可用 `docker logs -f cloud-downloader` 查看，便于核实到底删没删。
5. **查看进度**：任务列表显示进度条、文件数与已下载大小；下方运行日志显示扫描/转存/下载事件。若扫描阶段报错，日志会显示服务端原始错误码（`[quota]` / `扫描失败 … http=… code=… desc=…`），便于判断是代理出口、token 还是分享本身的问题。
6. **任务操作**：进行中的任务可「取消」（保留记录，之后可重试或重新添加同一链接恢复）；每个任务都有「删除」按钮，确认后**彻底移除任务记录**，且不会删除云盘副本或已下载到本地的文件。重复粘贴同一分享链接不会新增重复任务：会重新激活该任务并触发一次重新扫描；若该任务仍有未确认的云盘操作，则保持取消状态以免重复转存。

> 与 CLI 一样：PikPak 对机房 IP 有屏蔽，若分享扫描返回 `PROHIBITED` 需给 `mypikpak.com` 配住宅出口代理；非视频文件需要登录并转存到自己的网盘后才能下载。

## 安全说明

- Web 登录密码明文保存在 `~/.pikpak-web/config.json`（0600），请妥善保管；生产环境建议用 `WEB_PASSWORD` 环境变量注入并配合 HTTPS 反向代理。
- PikPak 凭证（`refresh_token` 与会话令牌）以 0600 权限存于状态目录的 `secrets.json`，不会写入公开仓库。
- 登录 Cookie 为 `HttpOnly`（180 天），密钥来自 `WEB_SECRET`。如需让所有设备重新登录，修改 `WEB_SECRET` 即可。
- 服务默认监听 `0.0.0.0`，请只在可信网络使用，或用反代理 + HTTPS 暴露。

## Docker 部署

镜像已通过 GitHub Actions 自动发布到 Docker Hub：**`totootao/cloud-downloader`**（镜像名与元数据均为中性名称，不含项目原名）。

```bash
# 先删除已存在的同名容器（不存在也不报错），避免名称/端口冲突
docker rm -f cloud-downloader 2>/dev/null || true

docker run -d \
  --name cloud-downloader \
  --restart unless-stopped \
  -p 7788:7788 \
  -e WEB_PASSWORD=你的密码 \
  -e HTTP_PROXY=http://192.168.3.254:7890 \
  -e HTTPS_PROXY=http://192.168.3.254:7890 \
  -e NO_PROXY=localhost,127.0.0.1 \
  -v /your/path/data:/data \
  totootao/cloud-downloader:latest
```

- `docker rm -f cloud-downloader`：删除已安装的同名旧容器（`|| true` 保证容器不存在时命令不中断），再启动新的，避免重复运行导致名称或端口冲突。
- `--restart unless-stopped`：**除非手动停止（`docker stop`），否则容器总会重启**——包括 Docker 守护进程重启、宿主机开机自启、以及进程异常退出。手动 `docker stop` 后不会自动拉起。
- `HTTP_PROXY` / `HTTPS_PROXY`：容器内 PikPak 的 API 请求与下载直链都走此代理（已实测 Bun 原生 `fetch` 遵循这两个变量）。PikPak 会屏蔽机房 IP，走住宅/家庭出口代理可避免 `PROHIBITED`。协议用 `http://` 前缀（即使代理转发 HTTPS 流量，环境变量值也是 http）。
- `NO_PROXY`：排除本地地址，避免容器内访问自身服务时也走代理。
- **代理可达性**：`192.168.3.254` 是局域网地址，需保证容器能路由到它。若代理软件只监听 `127.0.0.1`，容器将连不上——请把代理的「允许局域网连接」打开，或把地址换成宿主机在容器网络内可达的 IP。
- `-v /your/path/data:/data`：持久化 Web 登录密码、PikPak 凭证、任务库和下载文件（容器内 `/data/state` 与 `/data/downloads`）。不挂载也能跑，但重启后数据会丢。
- `WEB_PASSWORD`：不设则首次启动随机生成，用 `docker logs cloud-downloader` 查看。
- 其他环境变量（`WEB_PORT`、`WEB_OUTPUT` 等）见上表。
- 可用标签：`latest`、`sha-<提交>`、`YYYYMMDD-HHMMSS`。

常用管理命令：

```bash
docker stop cloud-downloader      # 手动停止（因 unless-stopped，不会自动重启）
docker start cloud-downloader     # 手动启动
docker restart cloud-downloader   # 重启
docker logs -f cloud-downloader   # 查看日志
docker rm -f cloud-downloader     # 删除容器
```

镜像由 `.github/workflows/docker-publish.yml` 在 push 到 main（改动涉及 Dockerfile/web/src/workflow）或手动触发（workflow_dispatch）时自动构建推送。Docker Hub 用户名与 token 以加密 Secrets（`DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`）形式存于仓库 Settings → Secrets and variables → Actions。

## 日志与排错

配置凭证失败时，详细原因会同时输出到 **容器日志** 和 **Web 页面下方「运行日志」区**：

```bash
docker logs --tail 200 cloud-downloader     # 或 docker logs -f cloud-downloader 实时跟踪
```

- `invalid_grant` / `invalid refresh token`：refresh_token 已失效或已被轮换，只能重新登录取全新 token，或改用「账号登录」。
- `quota: provider-error`：token **已通过验证**（refresh 与身份识别都成功），只是配额探测接口 `https://api-drive.mypikpak.com/drive/v1/about` 返回了错误。上层的 `requestJson` 为保护秘密会隐藏服务端描述，因此只显示笼统的 `provider-error`。新版已把该检查改为**非阻塞**（不阻止凭证保存），并把服务端原始响应（HTTP 状态 + 响应体）打印到日志，同时用 `okhttp` / 浏览器 UA / 带 `X-Device-ID` 三种请求头组合各探测一次。
- 日志里常见：
  - `code=9` / `captcha_invalid`（`Verification code is invalid`）：drive API 要求带有效的 `X-Captcha-Token`。新版已按 PikPak 网页的 Web 平台方案自动获取并注入该令牌（登录/启动后预热，失效时自动刷新重试）；若日志显示 `验证码令牌预热失败` 且含 `need verify` / `url`，说明该账号触发了人机验证，需先在浏览器登录一次解除，再重试。并发下载时多个请求可能同时收到 `code=9`：新版带令牌版本号协调，只有版本最新的请求真正刷新，其余直接用新令牌重放（日志显示 `令牌已由并发请求刷新，直接用新令牌重放`），避免刷新风暴。若只看到偶发一条 `code=9 令牌失效，刷新后重试` 属正常自愈；
  - `file_waiting ... 原因=xxx`：文件瞬时失败后进入重试等待，`原因=` 后面就是失败码（`rate_limited` 限流 / `traffic_quota` 流量额度 / `remote_request_failed` 请求失败 / `network_failure` 断网 等）。重试 3 次仍失败会转为 `failed`，可点「重试」；
  - `invalid captcha_sign`（`Signature verification failed`）：captcha 签名校验失败。签名用 15 层 MD5 链，且 **device_id 必须是 32 位小写十六进制**——带横杠的 UUID 会导致签名不匹配。新版已自动把设备 ID 规范化为 32 hex；若仍出现，请确认用的是最新镜像；
  - `error_code 16` / `unauthenticated`：access_token 未被 drive 域接受，多为 token 过期或签发域不匹配；
  - `4126` / `AccessProhibited` / `PROHIBITED:CN:<IP>`：容器出口是机房 IP，被地区限制，需把 `HTTP_PROXY` / `HTTPS_PROXY` 指向住宅/家庭出口；
  - 非 JSON 响应、`network-error`、连接超时：代理未生效或域名被拦截，检查代理软件的「允许局域网连接」与容器到 `192.168.3.254` 的可达性。

排查时把日志里 `[quota] ...` 开头的行完整贴出即可进一步定位。

**扫描完成（日志有 `scanned`）但文件一直 0/总数、没有任何 `saving`/`downloading` 事件**：这说明下载/转存循环被某个暂停或限流挡住了。这类暂停在命中时原本是静默跳过的（日志一片死寂），新版已做两件事：
- 容器启动时自动清除上一次运行残留的**所有**暂停、限流和队列暂停（日志会显示 `[start] 已清除上次运行残留的 ...`）——重启后 token/出口 IP/空间条件可能已变化，旧的判断不该继续卡住下载；真正的条件问题会在下一轮重新检测并重新暂停；
- 消费端被挡住时会打 `step 跳过:` / `presave 跳过:` 日志，明确标出是哪种原因（`pause=traffic_quota` / `rateLimited` / `queue_paused` 等）。看到该行即可对号入座：
  - `pause=traffic_quota` / `local_space` / `target_unavailable`：上次运行的条件暂停，重启已自动清；若运行中再次出现，说明条件真的不满足（流量受限/本地空间不足/目录不可写）；
  - `rateLimited=true`：触发了 429，等日志里的限流窗口过去即可；
  - `queue_paused=1`：队列被手动暂停，执行"全部开始"恢复。

## 目录结构

```
web/
  launch.ts       入口：配置加载、启动服务
  server.ts       HTTP 路由、登录鉴权、API
  runtime.ts      运行时：组装原项目引擎、单任务串行、任务/进度
  secrets.ts      文件型 SecretStore（替代系统钥匙串）
  public/
    index.html    主界面
    login.html    登录页
    app.js        前端逻辑
    style.css     样式
```

核心下载逻辑全部来自原项目 `src/`，Web 层只做驱动与界面，不改动原引擎。
