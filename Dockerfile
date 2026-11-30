# Cloud Downloader 容器镜像
# 基于 Bun 官方镜像，直接以 TypeScript 运行（无需编译）。
FROM oven/bun:1.4-slim

ENV NODE_ENV=production \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=7788 \
    WEB_STATE_DIR=/data/state \
    WEB_OUTPUT=/data/downloads

WORKDIR /app

# 先复制依赖清单，利用 Docker 层缓存。
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# 复制运行时所需源码（核心引擎 + Web 层）。
COPY tsconfig.json ./
COPY src ./src
COPY web ./web

# 数据卷：config.json、凭证、任务库、下载文件都落在 /data。
RUN mkdir -p /data/state /data/downloads

EXPOSE 7788

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.WEB_PORT||7788)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "web/launch.ts"]
