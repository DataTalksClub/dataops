const fs = require('node:fs');
const path = require('node:path');

const matrix = require('./frontend-capabilities.json');
const { collectCapabilityEvidence } = require('./capability-evidence');

const EVIDENCE_FILE = path.resolve(__dirname, '..', 'test-results', 'frontend-capability-evidence.json');

/**
 * Proves frontend capability coverage from one complete run of the suite:
 * either a full unsharded `playwright test`, or `playwright merge-reports`
 * over every shard blob of one CI run.
 */
class CapabilityEvidenceReporter {
  constructor() {
    this.results = new Map();
    this.shardError = null;
  }

  onConfigure(config) {
    // A single shard runs part of the suite, so its evidence is incomplete
    // by construction. merge-reports replays the merged run with no shard.
    if (config.shard) {
      this.shardError = `Capability evidence needs the complete suite, but this run is shard `
        + `${config.shard.current}/${config.shard.total}. Run shards with the blob reporter and `
        + 'merge them with e2e/merge-shard-reports.js.';
    }
  }

  onTestEnd(test, result) {
    // Retries replay in order under one test id, so the final attempt wins.
    this.results.set(test.id, {
      id: test.id,
      title: test.titlePath().join(' > '),
      status: result.status,
      annotations: result.annotations,
    });
  }

  onEnd() {
    const summary = this.shardError
      ? { ok: false, errors: [this.shardError], evidence: [], uncovered: [] }
      : collectCapabilityEvidence(matrix, [...this.results.values()]);
    fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    if (summary.ok) {
      console.log(`Frontend capability evidence complete: ${summary.evidence.length} stable states.`);
      return undefined;
    }
    console.error(summary.errors.join('\n'));
    return { status: 'failed' };
  }
}

module.exports = CapabilityEvidenceReporter;
module.exports.EVIDENCE_FILE = EVIDENCE_FILE;
