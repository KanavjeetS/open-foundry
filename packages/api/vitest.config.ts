import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Webhook URLs in the bundled domain packs use these ${NAME} placeholders.
    // Manifests that reference an unlisted name are refused at load time.
    env: {
      WEBHOOK_ENV_ALLOWLIST: "COREBANKING_WEBHOOK_URL,REGULATORY_WEBHOOK_URL,INVENTORY_WEBHOOK_URL",
    },
  },
});
