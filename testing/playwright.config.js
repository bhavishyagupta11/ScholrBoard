process.env.NODE_ENV = 'test';
import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateIntegrationTestDatabaseUri } from '../server/tests/helpers/testDatabaseGuard.js';

const DISCOVERY_OR_TOOL_ARGS = new Set([
  '--list',
  'test-server',
  'clear-cache',
  'show-report',
  'merge-reports',
  'run-test-mcp-server',
  'init-agents',
]);
const isDiscoveryOrTooling = process.argv.some((arg) => DISCOVERY_OR_TOOL_ARGS.has(arg));
const hasAnyReplicaEnv = Boolean(process.env.SCHOLR_TEST_RUN_ID || process.env.MONGODB_URI_TEST);
const hasFullReplicaEnv = Boolean(
  process.env.SCHOLR_TEST_RUN_ID && process.env.MONGODB_URI_TEST && process.env.MONGODB_URI,
);

// Allow editor test discovery (`--list` / `test-server`) when no run env is active,
// while blocking direct CLI test execution and rejecting partial/unsafe test DB env vars.
if (!isDiscoveryOrTooling || hasAnyReplicaEnv) {
  validateIntegrationTestDatabaseUri(process.env.MONGODB_URI_TEST);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 1,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 90_000,
  expect: {
    timeout: 20_000,
  },
  globalSetup: path.join(__dirname, 'global-setup.js'),
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:5173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    headless: true,
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: process.env.CI || !hasFullReplicaEnv ? undefined : [
    {
      command: 'npm run server',
      cwd: path.join(__dirname, '../server'),
      url: 'http://localhost:5000/api/health',
      reuseExistingServer: true,
      timeout: 120_000,
      env: {
        NODE_ENV: 'test',
      },
    },
    {
      command: 'npm run dev',
      cwd: path.join(__dirname, '../client'),
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      timeout: 120_000,
      env: {
        NODE_ENV: 'test',
      },
    },
  ],
});
