import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

export default defineConfig({
  output: "server",
  build: { format: "file" },
  ...(process.env.ASTRO_SITE ? { site: process.env.ASTRO_SITE } : {}),
  session: false,
  vite: { envDir: false },
  adapter: cloudflare({
    imageService: "passthrough",
  }),
});
