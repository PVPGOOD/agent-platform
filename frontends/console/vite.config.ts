import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { buildInfo } from "../../deploy/build-info.js";

const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig(({ mode, command }) => ({
  plugins: [react()],
  define: { __CONSOLE_BUILD__: JSON.stringify(buildInfo(root, command === "serve")) },
  envDir: root,
  optimizeDeps: {
    exclude: ["@agent-platform/api-contracts"],
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.PORT ?? loadEnv(mode, root, "").PORT ?? 3100}`,
        changeOrigin: true,
      },
    },
  },
}));
