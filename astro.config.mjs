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
    // Workers AI has no local simulator: only `astro dev` opts into remote
    // bindings, never build prerendering, preview, or `cf build`.
    remoteBindings: process.argv.slice(2)[0] === "dev" && process.env.NODE_ENV !== "production",
  }),
});
