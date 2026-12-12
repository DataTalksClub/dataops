const { defineConfig } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const { BERLIN_TIME_ZONE } = require('./e2e/helpers/business-date');
const { TEST_SERVER_PORT } = require('./e2e/test-server-port');

const AUTH_STATE_PATH = path.join(__dirname, 'e2e', '.auth-state.json');
const DEFAULT_AUTH_STATE = {
  cookies: [],
  origins: [
    {
      origin: `http://127.0.0.1:${TEST_SERVER_PORT}`,
      localStorage: [
        {
          name: 'dataops_token',
          value: 'e2e-bypass-token',
        },
        {
          name: 'dataops_user',
          value: JSON.stringify({
            id: '00000000-0000-0000-0000-000000000001',
            name: 'Grace',
            email: 'grace@datatalks.club',
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
        },
      ],
    },
  ],
};

// Create a usable auth state file if it doesn't exist (first run).
if (!fs.existsSync(AUTH_STATE_PATH)) {
  fs.writeFileSync(AUTH_STATE_PATH, JSON.stringify(DEFAULT_AUTH_STATE, null, 2));
}

const reporters = process.env.CI
  ? [['line'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
  : [['list']];
// A CI shard records its results as a blob. The merge job replays every
// shard's blob through the capability evidence reporter
// (e2e/merge-shard-reports.js), because one shard alone cannot prove coverage.
if (process.env.DATAOPS_E2E_BLOB_REPORT === '1') {
  reporters.push(['blob', { outputDir: path.join(__dirname, 'blob-report') }]);
}
if (process.env.DATAOPS_CAPABILITY_COVERAGE === '1') {
  reporters.push(['./e2e/capability-evidence-reporter.js']);
}

module.exports = defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  timeout: 30000,
  retries: process.env.CI ? 2 : 0,
  reporter: reporters,
  workers: 1,
  globalSetup: './e2e/global-setup.js',
  globalTeardown: './e2e/global-teardown.js',
  use: {
    baseURL: `http://127.0.0.1:${TEST_SERVER_PORT}`,
    timezoneId: BERLIN_TIME_ZONE,
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    // All browser tests use the auth state (pre-logged-in as Grace)
    storageState: AUTH_STATE_PATH,
  },
});
