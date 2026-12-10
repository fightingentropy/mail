import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  // Keep loopback request URLs in local dev so the DEV_AUTH bypass (from .dev.vars only) can apply.
  dev: { ip: "127.0.0.1", port: 8793, host: "localhost" },
  assetsDirectory: "./dist",
  // Observability is on, which would otherwise include Worker source maps in the Build Output.
  uploadSourceMaps: false,
});
