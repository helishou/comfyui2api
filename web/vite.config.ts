import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 构建产物进 ../dist/web，由引擎的 serve 直接托管（不额外起静态服务器）。
export default defineConfig({
    root: __dirname,
    base: "/",
    plugins: [react()],
    build: { outDir: "../dist/web", emptyOutDir: true },
    server: {
        port: 5273,
        proxy: { "/api": "http://127.0.0.1:8300", "/v1": "http://127.0.0.1:8300", "/media": "http://127.0.0.1:8300", "/health": "http://127.0.0.1:8300" },
    },
});
