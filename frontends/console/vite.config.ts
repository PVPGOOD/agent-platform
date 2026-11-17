import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  envDir: root,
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
