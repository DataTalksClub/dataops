// Reporters for `playwright merge-reports` over the Browser E2E shard blobs
// (see e2e/merge-shard-reports.js). testDir matches playwright.config.js so
// merged test locations resolve the same way as in a single full run.
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './e2e',
  reporter: [
    ['line'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
    ['./e2e/capability-evidence-reporter.js'],
  ],
});
