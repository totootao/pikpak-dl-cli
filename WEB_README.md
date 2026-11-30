# PikPak Web 下载器

在原项目 `pikpak-dl-cli` 基础上新增的 Web 界面。复用原项目的核心下载引擎（扫描、转存、分段下载、GCID 校验、断点续传），提供浏览器操作入口。

**特性**
- 🌐 浏览器里粘贴分享链接 + 提取码即可下载
- 🔒 密码登录，登录状态保持 **180 天**（HMAC 签名 Cookie）
- 🎯 **同时只下载 1 个任务**（单任务串行）
- 🔑 PikPak 凭证在网页设置页单独填写（refresh_token），不写死在代码里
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
2. **配置凭证**：点右上角「设置」，填写 PikPak 的 `refresh_token` 并保存。
   - 获取方法：无痕窗口打开 <https://mypikpak.com/drive> 并登录 → F12 控制台执行
     `JSON.parse(localStorage.getItem("credentials_YUMx5nI8ZU8Ap8pm")).refresh_token` → 复制输出的字符串。
   - 注意：**不要点退出登录**（会吊销 token），填完直接关闭无痕窗口。
3. **下载**：回到主页，粘贴分享链接和提取码（支持官方复制的整段分享文本），点「开始下载」。
4. **查看进度**：任务列表显示进度条、文件数与已下载大小；下方运行日志显示扫描/转存/下载事件。

> 与 CLI 一样：PikPak 对机房 IP 有屏蔽，若分享扫描返回 `PROHIBITED` 需给 `mypikpak.com` 配住宅出口代理；非视频文件需要登录并转存到自己的网盘后才能下载。

## 安全说明

- Web 登录密码明文保存在 `~/.pikpak-web/config.json`（0600），请妥善保管；生产环境建议用 `WEB_PASSWORD` 环境变量注入并配合 HTTPS 反向代理。
- PikPak 凭证（`refresh_token` 与会话令牌）以 0600 权限存于状态目录的 `secrets.json`，不会写入公开仓库。
- 登录 Cookie 为 `HttpOnly`（180 天），密钥来自 `WEB_SECRET`。如需让所有设备重新登录，修改 `WEB_SECRET` 即可。
- 服务默认监听 `0.0.0.0`，请只在可信网络使用，或用反代理 + HTTPS 暴露。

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
