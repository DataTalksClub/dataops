#!/usr/bin/env node
'use strict';

/**
 * Merge every Browser E2E shard of one CI run into one report, and prove
 * frontend capability coverage from that complete merged run.
 *
 *   node e2e/merge-shard-reports.js <blob-dir> <shard-total>
 *
 * Fails unless <blob-dir> holds exactly one blob per shard (report-1.zip ..
 * report-N.zip), merging succeeds, and the capability evidence reporter
 * records ok over the merged results. `playwright merge-reports` itself exits
 * 0 even when a reporter fails, so the evidence file is the gate.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EVIDENCE_FILE } = require('./capability-evidence-reporter');

function expectedBlobNames(total) {
  const width = String(total).length;
  return Array.from({ length: total }, (_, index) => `report-${String(index + 1).padStart(width, '0')}.zip`);
}

function checkShardBlobs(blobDir, total) {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`Shard total must be a positive integer, got ${total}`);
  }
  if (!fs.existsSync(blobDir) || !fs.statSync(blobDir).isDirectory()) {
    throw new Error(`Blob report directory ${blobDir} does not exist; no shard reported results`);
  }
  const present = fs.readdirSync(blobDir).filter((name) => name.endsWith('.zip')).sort();
  const expected = expectedBlobNames(total);
  const missing = expected.filter((name) => !present.includes(name));
  const unexpected = present.filter((name) => !expected.includes(name));
  if (missing.length || unexpected.length) {
    const details = [];
    if (missing.length) details.push(`missing ${missing.join(', ')}`);
    if (unexpected.length) details.push(`unexpected ${unexpected.join(', ')}`);
    throw new Error(`Shard blobs do not cover the complete ${total}-shard run: ${details.join('; ')}`);
  }
  return expected;
}

function main(argv) {
  const [blobDirArg, totalArg] = argv;
  if (!blobDirArg || !totalArg) {
    throw new Error('usage: node e2e/merge-shard-reports.js <blob-dir> <shard-total>');
  }
  const backendDir = path.resolve(__dirname, '..');
  const blobDir = path.resolve(process.cwd(), blobDirArg);
  const blobs = checkShardBlobs(blobDir, Number(totalArg));
  console.log(`Merging ${blobs.length} shard blobs: ${blobs.join(', ')}`);

  fs.rmSync(EVIDENCE_FILE, { force: true });
  const merge = spawnSync(
    'npx',
    ['playwright', 'merge-reports', '--config', path.join(backendDir, 'playwright.merge.config.js'), blobDir],
    { cwd: backendDir, stdio: 'inherit' },
  );
  if (merge.status !== 0) {
    throw new Error(`playwright merge-reports exited with ${merge.status ?? merge.signal}`);
  }
  if (!fs.existsSync(EVIDENCE_FILE)) {
    throw new Error(`Merged run wrote no capability evidence at ${EVIDENCE_FILE}`);
  }
  const summary = JSON.parse(fs.readFileSync(EVIDENCE_FILE, 'utf8'));
  if (summary.ok !== true) {
    throw new Error(`Merged capability evidence is incomplete:\n${(summary.errors || []).join('\n')}`);
  }
  console.log(`Merged capability evidence complete across ${blobs.length} shards: ${summary.evidence.length} stable states.`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message.split('\n')[0]}`);
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { checkShardBlobs, expectedBlobNames };
