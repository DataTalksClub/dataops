import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

/**
 * The type-index stamp recognises the SDK's command objects, and what those
 * are called depends on how the code is loaded. From source every class keeps
 * its name; the deployed bundle carries the document client's commands next to
 * the client package's classes of the same name, and esbuild renames one side.
 * So the stamp is asserted once through a bundle built like the Lambda artifact
 * (see build-sam-artifact.mjs), not only from source.
 */
const PROBE = `
import { BatchWriteCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { stampSponsorCrmWrite } from './src/db/sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM } from './src/db/tableNames';

const table = TABLE_SPONSOR_CRM;
const commands = {
  put: new PutCommand({ TableName: table, Item: { PK: 'ORGANIZATION#1', SK: 'ORGANIZATION#1' } }),
  transact: new TransactWriteCommand({ TransactItems: [{ Put: { TableName: table, Item: { PK: 'CONTACT#1', SK: 'CONTACT#1' } } }] }),
  batch: new BatchWriteCommand({ RequestItems: { [table]: [{ PutRequest: { Item: { PK: 'DEAL#1', SK: 'DEAL#1' } } }] } }),
};
console.log(JSON.stringify({
  // Diagnostics only: the rename itself is the bundler's business, not a contract.
  names: Object.fromEntries(Object.entries(commands).map(([key, command]) => [key, command.constructor.name])),
  written: Object.fromEntries(Object.entries(commands).map(([key, command]) => [key, stampSponsorCrmWrite(command)])),
  items: {
    put: commands.put.input.Item.GSI5PK,
    transact: commands.transact.input.TransactItems[0].Put.Item.GSI5PK,
    batch: commands.batch.input.RequestItems[table][0].PutRequest.Item.GSI5PK,
  },
}));
`;

describe('sponsor CRM type index in the deployed bundle', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sponsor-crm-type-index-'));
  after(() => rmSync(directory, { recursive: true, force: true }));

  it('stamps every write after the bundler has renamed the SDK command classes', async () => {
    const bundle = join(directory, 'probe.cjs');
    await build({
      stdin: { contents: PROBE, resolveDir: resolve(__dirname, '..'), loader: 'ts' },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node24',
      outfile: bundle,
      logLevel: 'silent',
    });
    const run = spawnSync(process.execPath, [bundle], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);

    const result = JSON.parse(run.stdout);
    const expected = { put: ['ORGANIZATION'], transact: ['CONTACT'], batch: ['DEAL'] };
    assert.deepEqual(result.written, expected, `command classes in the bundle: ${JSON.stringify(result.names)}`);
    assert.deepEqual(result.items, { put: 'ORGANIZATION', transact: 'CONTACT', batch: 'DEAL' });
  });
});
