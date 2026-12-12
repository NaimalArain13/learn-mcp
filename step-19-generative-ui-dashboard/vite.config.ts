// Step 19: the build. `cf dev`, `cf build` and `cf deploy` bundle the Worker
// with Vite and Cloudflare's Vite plugin, which reads cloudflare.config.ts.
// (Steps 01 to 18 used Wrangler's bundler and wrangler.jsonc.)
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // Some dependencies import Zod as "zod" and one as "zod/v4". Bundled
    // separately they become two copies of Zod, and the Worker stops at
    // startup with "ZodLazy is not a constructor". Pointing "zod/v4" at "zod"
    // gives the bundle one copy (both names are Zod 4 in the version we pin).
    alias: { "zod/v4": "zod" },
  },
});
