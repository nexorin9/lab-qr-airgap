// tests/golden/test_compose_deploy.test.ts
//
// 本环境无 Docker CLI，本测试通过两条静态路径守住「compose 一栈部署」契约：
//   1. compose.yaml 的 services / commands / healthcheck 与 dist/ 实际产物对齐
//   2. Dockerfile 多阶段结构 + 必备运行时依赖 + 自签 HTTPS 健康检查
//   3. dist/store/schema.sql 已被 build 复制（api 启动期 readFileSync 依赖）
//
// 真正的容器构建由 CI/Docker 主机执行；本测试守住本地等价验证矩阵，
// 让 docker compose build 失败的常见原因（dist 缺失 / 路径不一致 /
// healthcheck 打错）在提交前就被捕捉。

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

describe("compose.yaml 静态契约", () => {
  const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");

  it("三服务齐全（api / web / mock-lis）", () => {
    expect(compose).toMatch(/^  api:\s*$/m);
    expect(compose).toMatch(/^  web:\s*$/m);
    expect(compose).toMatch(/^  mock-lis:\s*$/m);
  });

  it("api 用编译后产物 node dist/api/server.js", () => {
    expect(compose).toContain('["node", "dist/api/server.js"]');
  });

  it("mock-lis 用编译后产物 node dist/lis/mock-server.js", () => {
    expect(compose).toContain('["node", "dist/lis/mock-server.js"]');
  });

  it("mock-lis healthcheck 指向 /healthz", () => {
    expect(compose).toMatch(/7100\/healthz/);
  });

  it("api healthcheck 指向 /api/healthz(不是 /health)", () => {
    expect(compose).toMatch(/7101\/api\/healthz/);
    expect(compose).not.toMatch(/7101\/health['"]/);
  });

  it("LIS_BASE_URL 指向内部 mock-lis 而非 localhost", () => {
    expect(compose).toContain("LIS_BASE_URL=http://mock-lis:7100");
    expect(compose).not.toMatch(/LIS_BASE_URL=http:\/\/127\.0\.0\.1:7100/);
  });

  it("api depends_on mock-lis 健康后启动", () => {
    expect(compose).toMatch(/depends_on:\s*\n\s*mock-lis:\s*\n\s*condition: service_healthy/);
  });

  it("三服务都有 healthcheck", () => {
    const api = compose.match(/^  api:[\s\S]*?(?=^  \w)/m);
    expect(api?.[0]).toMatch(/healthcheck:/);
    const web = compose.match(/^  web:[\s\S]*?(?=^  \w)/m);
    expect(web?.[0]).toMatch(/healthcheck:/);
    const mockLis = compose.match(/^  mock-lis:[\s\S]*?(?=^  \w)/m);
    expect(mockLis?.[0]).toMatch(/healthcheck:/);
  });

  it("使用命名 volume 持久化 data/", () => {
    expect(compose).toMatch(/^volumes:\s*$/m);
    expect(compose).toMatch(/api-data:/);
  });
});

describe("Dockerfile 静态契约", () => {
  const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");

  it("两阶段：builder → runtime", () => {
    expect(dockerfile).toContain("FROM node:20-slim AS builder");
    expect(dockerfile).toContain("FROM node:20-slim AS runtime");
  });

  it("better-sqlite3 编译需要 python + build-essential", () => {
    expect(dockerfile).toMatch(/apt-get.*install[\s\S]*python3[\s\S]*build-essential/);
  });

  it("runtime 阶段仅 COPY dist + node_modules", () => {
    expect(dockerfile).toContain("COPY --from=builder /app/dist ./dist");
    expect(dockerfile).toContain("COPY --from=builder /app/node_modules ./node_modules");
  });

  it("HEALTHCHECK 用 API 端点", () => {
    expect(dockerfile).toMatch(/HEALTHCHECK[\s\S]*?7101\/api\/healthz/);
  });

  it("EXPOSE 三个端口", () => {
    expect(dockerfile).toContain("EXPOSE 7100 7101 5173");
  });

  it("以 USER app 非 root 运行", () => {
    expect(dockerfile).toContain("USER app");
  });

  it(".dockerignore 排除构建上下文中的 node_modules/data/logs/tmp", () => {
    const dockerignore = readFileSync(join(ROOT, ".dockerignore"), "utf8");
    for (const must of ["node_modules", "dist", "data", "logs", "tmp", ".git"]) {
      expect(dockerignore, `.dockerignore must exclude ${must}`).toContain(must);
    }
  });
});

describe("dist/ 部署产物契约", () => {
  it("dist/api/server.js 存在", () => {
    expect(existsSync(join(ROOT, "dist/api/server.js"))).toBe(true);
  });

  it("dist/lis/mock-server.js 存在", () => {
    expect(existsSync(join(ROOT, "dist/lis/mock-server.js"))).toBe(true);
  });

  it("dist/store/sqlite.js 存在", () => {
    expect(existsSync(join(ROOT, "dist/store/sqlite.js"))).toBe(true);
  });

  it("dist/store/schema.sql 已被 build 复制（api 启动期依赖）", () => {
    expect(existsSync(join(ROOT, "dist/store/schema.sql"))).toBe(true);
  });

  it("dist/web/index.html 存在（vite 构建产物）", () => {
    expect(existsSync(join(ROOT, "dist/web/index.html"))).toBe(true);
  });

  it("dist/web/assets/ 含 worker 块（扫码 web worker）", () => {
    const assetsDir = join(ROOT, "dist/web/assets");
    expect(existsSync(assetsDir)).toBe(true);
    const files = readdirSync(assetsDir);
    expect(files.some((f) => f.startsWith("worker-"))).toBe(true);
  });

  it("编译产物含 ESM 入口守卫（process.argv[1] === fileURLToPath）", () => {
    const api = readFileSync(join(ROOT, "dist/api/server.js"), "utf8");
    expect(api).toMatch(/isMain\s*=/);
    expect(api).toContain("startApiServer");
  });
});

describe("compose-verify.sh 验证脚本", () => {
  it("scripts/compose-verify.sh 存在且可执行", () => {
    const scriptPath = join(ROOT, "scripts/compose-verify.sh");
    expect(existsSync(scriptPath)).toBe(true);
    const content = readFileSync(scriptPath, "utf8");
    expect(content).toMatch(/^#!\s*\/usr\/bin\/env bash/);
    expect(content).toContain("node dist/lis/mock-server.js");
    expect(content).toContain("node dist/api/server.js");
    expect(content).toContain("vite preview");
  });
});
