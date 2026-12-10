// Deployment settings for cf. wrangler.jsonc names the same Worker so
// `wrangler secret put --name mail` and `wrangler dev` agree; keep the two in step.
import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  accountId: "9349e7e9527ec0aad29368255a686ec4",
  worker: {
    name: "mail",
    compatibilityDate: "2026-07-15",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker/index.ts",
    workersDev: false,
    previewUrls: false,
    domains: ["mail.erlin.org"],
    observability: { enabled: true },
    assets: {
      notFoundHandling: "single-page-application",
      // The API never comes from static assets: the Worker checks sign-in first.
      runWorkerFirst: ["/api/*"],
    },
    // Sync every minute; each run stays under a minute and Gmail's quota (worker/sync.ts).
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    env: {
      // Local .dev.vars may turn these on; they stay off in production.
      DEV_AUTH: bindings.text("false"),
      DEMO: bindings.text("false"),
      DB: bindings.d1({
        name: "mail-db",
        id: "ad4f83aa-4207-42da-8e07-dc0bd44f4a55",
      }),
      // Cloudflare Access (one-time PIN) protects mail.erlin.org; the Worker verifies its JWT too.
      ACCESS_TEAM_DOMAIN: bindings.text("fightingentropy.cloudflareaccess.com"),
      // Audience (AUD) tag of the "mail" Access application (a second one, "mail icons", lets the icons through).
      ACCESS_AUD: bindings.text("b4d682a25196ccf25bd242175c17498ce5a24a946dee030fceae6943f8ce7173"),
      ASSETS: bindings.assets(),
    },
  },
});
