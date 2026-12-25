import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// https://vite.dev/config/
export default defineConfig({
  base: "./", // chạy được ở đường dẫn con của GitHub Pages
  plugins: [react(), tailwindcss()],
  worker: { format: "es" },
  server: { allowedHosts: true },
  build: { chunkSizeWarningLimit: 2000 },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
