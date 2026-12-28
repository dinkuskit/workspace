// A disposable EmDash site. WORKSPACE=off is the same site without the plugin.
import node from "@astrojs/node";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import emdash, { local } from "emdash/astro";
import { sqlite } from "emdash/db";
import workspace from "../../dist/index.mjs";

const data = process.env.SITE_DATA;
export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
  outDir: `${data}/dist`,
  cacheDir: `${data}/astro`,
  devToolbar: { enabled: false },
  integrations: [
    react(),
    emdash({
      database: sqlite({ url: `file:${data}/site.db` }),
      storage: local({ directory: `${data}/uploads`, baseUrl: "/_emdash/api/media/file" }),
      ...(process.env.WORKSPACE !== "off" && {
        sandboxed: [workspace],
        sandboxRunner: "@emdash-cms/sandbox-workerd/sandbox",
      }),
    }),
  ],
});
