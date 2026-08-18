// Vite 自签名 HTTPS 配置：local LAN 跨设备访问摄像头需要 secure context
// Phase 4 后续 task 补齐 src/scanner/web/ 实际页面与 React 组件
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";

export default defineConfig({
  root: "src/scanner/web",
  plugins: [react(), basicSsl()],
  publicDir: false,
  server: {
    https: true,
    port: 5173,
    strictPort: false,
    host: "127.0.0.1",
  },
  build: {
    outDir: "../../../dist/web",
    emptyOutDir: true,
    sourcemap: true,
  },
  preview: {
    https: true,
    port: 5173,
    host: "127.0.0.1",
  },
});
