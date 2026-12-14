import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import sitemap from "@astrojs/sitemap";

export default defineConfig({
  site: "https://qryptex.in",
  trailingSlash: "never",

  // Hybrid static + Worker SSR on Cloudflare Workers; pre-compile local images at build time
  adapter: cloudflare({ imageService: "compile" }),

  integrations: [
    sitemap({
      filter: (page) =>
        !page.includes("/errors/") &&
        !page.includes("/api/"),
      serialize(item) {
        // Keep non-root URLs normalized without trailing slashes to match html_handling: "drop-trailing-slash".
        if (item.url !== "https://qryptex.in/" && item.url.endsWith("/")) {
          item.url = item.url.slice(0, -1);
        }
        return item;
      },
    }),
  ],

  prefetch: {
    prefetchAll: true,
    defaultStrategy: "hover",
  },
});
