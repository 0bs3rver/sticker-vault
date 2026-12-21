import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30000,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    headless: true,
    storageState: 'tests/e2e/seed-onboarded.json', // B14 D9 config 级播种：既有 spec 视为回访用户（首进 spec 文件级空态覆盖）
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
  ],
  webServer: {
    command: 'node scripts/serve.mjs 5173',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: true,
  },
});
