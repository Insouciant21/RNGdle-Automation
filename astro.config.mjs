import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import { configPath } from "./scripts/lib/deployment-config.mjs";

export default defineConfig({
  output: "server",
  build: { format: "file" },
  ...(process.env.ASTRO_SITE ? { site: process.env.ASTRO_SITE } : {}),
  session: false,
  adapter: cloudflare({
    imageService: "passthrough",
    configPath: configPath(),
  }),
});
