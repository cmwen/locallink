import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/e2e',
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
  },
});
