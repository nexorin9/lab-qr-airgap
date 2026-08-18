# 检验扫码单向回传系统 · 多阶段构建
# 阶段 1：builder —— 安装完整依赖并编译 TS + Vite
# 阶段 2：runtime —— 仅含 deps + dist 的最小运行时镜像

# ---------- Stage 1: builder ----------
FROM node:20-slim AS builder

WORKDIR /app

# 优先复制 lockfile 让缓存命中
COPY package.json package-lock.json ./

# better-sqlite3 在 node 20-slim 上需要 python + build-essential
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 build-essential ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 完整依赖（含 devDependencies：tsc / vite / playwright 等）
RUN npm ci --include=dev

# 复制其余源码并编译
COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY tests ./tests
COPY index.html ./index.html 2>/dev/null || true

# tsc 编译服务侧 TS 到 dist/api, dist/lis, dist/store, dist/core, dist/encoder, dist/scanner
RUN npx tsc -p tsconfig.json

# vite 构建 Web SPA 到 dist/web
RUN npx vite build

# 清理 src/tests/node_modules 缓存以减小下一阶段镜像
RUN npm prune --omit=dev

# ---------- Stage 2: runtime ----------
FROM node:20-slim AS runtime

WORKDIR /app

# 运行时：只需 better-sqlite3 原生模块 + 生产依赖
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 复制生产 node_modules
COPY --from=builder /app/node_modules ./node_modules

# 复制编译产物
COPY --from=builder /app/dist ./dist

# 复制 schema 与必要资源（SQLite 初始化脚本）
COPY src/store/schema.sql ./dist/store/schema.sql
COPY src/store/schema_v0.2.sql ./dist/store/schema_v0.2.sql 2>/dev/null || true

# 数据与日志目录
RUN mkdir -p /app/data /app/logs

# 非 root 用户运行
RUN groupadd -r app && useradd -r -g app app \
    && chown -R app:app /app
USER app

# 暴露端口
EXPOSE 7100 7101 5173

# 默认 healthcheck：API 服务可用
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7101/api/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 默认入口：API 服务（compose 启动时通过 command 覆写）
CMD ["node", "dist/api/server.js"]
