import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Webhook URLs in this pack use these ${NAME} placeholders (see actions/*.yaml).
    env: {
      WEBHOOK_ENV_ALLOWLIST: 'COREBANKING_WEBHOOK_URL,REGULATORY_WEBHOOK_URL',
    },
  },
});
