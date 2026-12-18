import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { route } from '../src/router';
const GRACE_USER_ID = '00000000-0000-0000-0000-000000000001';

const IMPORT_FIXTURE = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/sponsor-crm-import.json'), 'utf8'));
const grace = { 'x-user-id': GRACE_USER_ID };

const invoke = (method: string, path: string, body?: unknown, headers: Record<string, string> = grace) => {
  const url = new URL(path, 'http://sponsor-crm.test');
  return handler({
    httpMethod: method,
    path: url.pathname,
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {});
};
const data = (response: any) => JSON.parse(response.body);

describe('sponsor CRM newsletters', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
  });
  after(stopLocal);

  it('creates, lists with health, and imports by slug', async () => {
    const created = await invoke('POST', '/api/sponsor-crm/newsletters', {
      name: 'Data Engineering Weekly',
      url: 'https://www.dataengineeringweekly.com/archive',
      senders: ['dataengineeringweekly@substack.com'],
      cadence: 'Weekly',
      expectedIntervalDays: 7,
      subscriptionStatus: 'subscribed',
      subscribedAt: '2026-09-01',
    });
    assert.equal(created.statusCode, 201, created.body);
    const newsletter = data(created);
    assert.equal(newsletter.slug, 'data-engineering-weekly');
    assert.equal(newsletter.mailbox, 'newsletter@dtcdev.click');
    assert.equal(newsletter.health, 'missing');

    const pending = data(await invoke('POST', '/api/sponsor-crm/newsletters', {
      name: 'Import AI',
      url: 'https://importai.substack.com/archive',
      cadence: 'Weekly',
      expectedIntervalDays: 7,
      subscriptionStatus: 'pending',
    }));
    assert.equal(pending.health, 'pending');

    const listed = data(await invoke('GET', '/api/sponsor-crm/newsletters?today=2026-10-12&limit=50'));
    assert.equal(listed.items[0].id, newsletter.id);
    assert.equal(listed.items[0].health, 'missing');

    const imported = await invoke('POST', '/api/sponsor-crm/imports', IMPORT_FIXTURE);
    assert.equal(imported.statusCode, 200, imported.body);
    assert.ok(data(imported).newsletters >= 1);
    const digest = data(await invoke('GET', '/api/sponsor-crm/newsletters?search=example-digest&today=2026-10-12')).items
      .find((item: any) => item.slug === 'example-digest');
    assert.ok(digest);
    assert.equal(digest.mailbox, 'newsletter@example.invalid');

    const again = await invoke('POST', '/api/sponsor-crm/imports', {
      newsletters: [{
        name: 'Example Digest',
        slug: 'example-digest',
        url: 'https://digest.example.invalid/archive',
        expectedIntervalDays: 7,
        subscriptionStatus: 'subscribed',
      }],
    });
    assert.equal(data(again).newsletters, 0);
    assert.ok(data(again).duplicates >= 1);
  });

  it('records issues with their sponsors as leads and shows them per newsletter', async () => {
    const newsletter = data(await invoke('POST', '/api/sponsor-crm/newsletters', {
      name: 'Example Signals',
      url: 'https://signals.example.invalid',
      senders: ['signals@news.example.invalid'],
      expectedIntervalDays: 7,
      subscriptionStatus: 'subscribed',
    }));
    const path = `/api/sponsor-crm/newsletters/${newsletter.id}/issues`;
    const first = await invoke('POST', path, {
      issueKey: 'signals.example.invalid/p/issue-1',
      title: 'Issue 1',
      publishedAt: '2026-09-01',
      url: 'https://signals.example.invalid/p/issue-1',
      source: 'public-archive',
      sponsors: [{ name: 'Acme Data', url: 'https://acme.example.invalid', blurb: 'Pipelines' }],
    });
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(data(first).leads[0].outcome, 'created');
    const replay = await invoke('POST', path, {
      issueKey: 'signals.example.invalid/p/issue-1',
      title: 'Issue 1',
      publishedAt: '2026-09-01',
      source: 'public-archive',
      sponsors: [{ name: 'Acme Data', url: 'https://acme.example.invalid', blurb: 'Pipelines' }],
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(data(replay).outcome, 'duplicate');
    assert.equal(data(replay).leads[0].outcome, 'duplicate');
    const empty = await invoke('POST', path, {
      issueKey: 'signals.example.invalid/p/issue-2',
      title: 'Issue 2',
      publishedAt: '2026-09-08',
      source: 'public-archive',
      sponsors: [],
    });
    assert.equal(empty.statusCode, 201, empty.body);
    assert.equal((await invoke('POST', path, { issueKey: 'x', title: 'X', publishedAt: 'soon', source: 'public-archive' })).statusCode, 400);
    assert.equal((await invoke('POST', path, { issueKey: 'x', title: 'X', publishedAt: '2026-09-08', source: 'public-archive', extra: 1 })).statusCode, 400);

    const issues = data(await invoke('GET', path)).items;
    assert.deepEqual(issues.map((item: any) => [item.title, item.sponsors.map((sponsor: any) => sponsor.name)]), [
      ['Issue 2', []],
      ['Issue 1', ['Acme Data']],
    ]);
    assert.ok(issues[1].sponsors[0].leadId);
    const lead = data(await invoke('GET', `/api/sponsor-crm/leads/${issues[1].sponsors[0].leadId}`));
    assert.equal(lead.sourceType, 'newsletter-archive');
    assert.equal(lead.newsletter.name, 'Example Signals');
    assert.equal(lead.newsletter.sender, 'signals@news.example.invalid');

    const listed = data(await invoke('GET', '/api/sponsor-crm/newsletters?search=example-signals')).items[0];
    assert.equal(listed.issues.issueCount, 2);
    assert.equal(listed.issues.lastIssueAt, '2026-09-08');
    assert.equal(listed.issues.issuesWithoutSponsors, 1);
    assert.deepEqual(listed.issues.sponsors, [{ name: 'Acme Data', count: 1 }]);
    assert.equal(data(await invoke('GET', `/api/sponsor-crm/newsletters/${newsletter.id}`)).issues.issueCount, 2);
    assert.equal((await invoke('GET', '/api/sponsor-crm/newsletters/missing-id/issues')).statusCode, 404);
  });

  it('opens one newsletter from its own issues, with the facts the list gives it', async () => {
    const create = async (name: string, sender: string) => data(await invoke('POST', '/api/sponsor-crm/newsletters', {
      name, url: `https://${name.toLowerCase().replace(/\s+/g, '-')}.example.invalid`, senders: [sender],
      expectedIntervalDays: 7, subscriptionStatus: 'subscribed',
    }));
    const mine = await create('Scoped Weekly', 'weekly@scoped.example.invalid');
    const other = await create('Neighbour Digest', 'digest@neighbour.example.invalid');
    for (const [newsletter, key, sponsor] of [[mine, 'scoped/1', 'Scoped Sponsor'], [mine, 'scoped/2', ''], [other, 'neighbour/1', 'Neighbour Sponsor']] as const) {
      const posted = await invoke('POST', `/api/sponsor-crm/newsletters/${newsletter.id}/issues`, {
        issueKey: key, title: `Issue ${key}`, publishedAt: '2026-10-06', source: 'public-archive',
        sponsors: sponsor ? [{ name: sponsor, url: 'https://sponsor.example.invalid', blurb: 'Synthetic' }] : [],
      });
      assert.equal(posted.statusCode, 201, posted.body);
    }

    // Every issue read names this newsletter or no newsletter: no other newsletter's issues leave storage.
    const issueReads: Array<Record<string, any>> = [];
    const observed = { send: async (command: any) => {
      if (command instanceof QueryCommand && command.input.ExpressionAttributeValues?.[':type'] === 'NEWSLETTER-ISSUE') issueReads.push(command.input);
      return client.send(command);
    } } as unknown as DynamoDBDocumentClient;
    const read = async (path: string) => {
      const url = new URL(path, 'http://sponsor-crm.test');
      const response = await route({ httpMethod: 'GET', path: url.pathname, headers: grace, queryStringParameters: Object.fromEntries(url.searchParams), body: null }, observed);
      assert.equal(response.statusCode, 200, response.body);
      return JSON.parse(response.body);
    };
    const one = await read(`/api/sponsor-crm/newsletters/${mine.id}?today=2026-10-10`);
    const issues = (await read(`/api/sponsor-crm/newsletters/${mine.id}/issues`)).items;
    assert.equal(issueReads.length, 2);
    for (const input of issueReads) {
      assert.match(input.FilterExpression, /^newsletterId = :newsletterId OR attribute_not_exists\(newsletterId\)/);
      assert.equal(input.ExpressionAttributeValues[':newsletterId'], mine.id);
    }
    assert.deepEqual(issues.map((issue: any) => issue.issueKey).sort(), ['scoped/1', 'scoped/2']);
    assert.deepEqual(issues.flatMap((issue: any) => issue.sponsors.map((sponsor: any) => sponsor.name)), ['Scoped Sponsor']);
    const listed = data(await invoke('GET', '/api/sponsor-crm/newsletters?limit=100&today=2026-10-10')).items.find((item: any) => item.id === mine.id);
    assert.deepEqual(one, listed);
    assert.equal(one.issues.issueCount, 2);
    assert.equal((await invoke('GET', '/api/sponsor-crm/newsletters/missing-id')).statusCode, 404);
  });
});
