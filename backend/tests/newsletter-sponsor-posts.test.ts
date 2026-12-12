/**
 * Sponsored posts stay scheduled work once the materials are approved
 * (t3009u, t3011u): the schedule-sponsorship Tasks cannot be skipped or
 * closed with a skip-closure note while their slot's confirm-sponsor-copy-ready
 * is done, and the daily check alerts Orin while approved posts are unscheduled.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createTemplate } from '../src/db/templates';
import { listTasksByCard } from '../src/db/tasks';
import { createUserWithId } from '../src/db/users';
import {
  confirmRefForSlot,
  isSponsorPostScheduleTask,
  scheduleRefsForSlot,
  scheduleTaskSlot,
  sponsorPostSlotStates,
  unscheduledSponsorPostSlots,
} from '../src/newsletter/sponsorSocialSchedule';
import {
  runNewsletterSponsorPostCheck,
  type SponsorPostEmail,
} from '../src/newsletter/sponsorPostCheck';
import { getTaskConsistent } from '../src/db/tasks';

const sent: SponsorPostEmail[] = [];
const stubSend = async (_client: unknown, email: SponsorPostEmail) => {
  sent.push(email);
  return { sent: true };
};

const today = new Date().toISOString().slice(0, 10);
const addDays = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

describe('sponsor-post schedule vocabulary', () => {
  it('maps schedule refs to slots and approval refs', () => {
    assert.strictEqual(scheduleTaskSlot('schedule-sponsorship-linkedin'), 'primary');
    assert.strictEqual(scheduleTaskSlot('schedule-sponsorship-twitter'), 'primary');
    assert.strictEqual(scheduleTaskSlot('secondary-schedule-sponsorship-linkedin'), 'secondary');
    assert.strictEqual(scheduleTaskSlot('secondary-schedule-sponsorship-twitter'), 'secondary');
    assert.strictEqual(scheduleTaskSlot('send-email-sponsor-publication-live'), null);
    assert.strictEqual(scheduleTaskSlot('confirm-sponsor-copy-ready'), null);
    assert.ok(isSponsorPostScheduleTask('secondary-schedule-sponsorship-twitter'));
    assert.ok(!isSponsorPostScheduleTask('fill-sponsored-block'));
    assert.strictEqual(confirmRefForSlot('primary'), 'confirm-sponsor-copy-ready');
    assert.strictEqual(confirmRefForSlot('secondary'), 'secondary-confirm-sponsor-copy-ready');
    assert.deepStrictEqual(scheduleRefsForSlot('primary'), ['schedule-sponsorship-linkedin', 'schedule-sponsorship-twitter']);
  });

  it('flags approved slots with open or skipped schedule tasks', () => {
    const states = sponsorPostSlotStates([
      { templateTaskRef: 'confirm-sponsor-copy-ready', status: 'done' },
      { templateTaskRef: 'schedule-sponsorship-linkedin', status: 'todo' },
      { templateTaskRef: 'schedule-sponsorship-twitter', status: 'skipped' },
    ]);
    assert.deepStrictEqual(unscheduledSponsorPostSlots([
      { templateTaskRef: 'confirm-sponsor-copy-ready', status: 'done' },
      { templateTaskRef: 'schedule-sponsorship-linkedin', status: 'todo' },
      { templateTaskRef: 'schedule-sponsorship-twitter', status: 'skipped' },
    ]), [{
      slot: 'primary',
      materialsApproved: true,
      openScheduleRefs: ['schedule-sponsorship-linkedin', 'schedule-sponsorship-twitter'],
    }]);
    assert.strictEqual(states.length, 1);

    // Unapproved materials never flag, even with open schedule tasks.
    assert.deepStrictEqual(unscheduledSponsorPostSlots([
      { templateTaskRef: 'confirm-sponsor-copy-ready', status: 'todo' },
      { templateTaskRef: 'schedule-sponsorship-linkedin', status: 'todo' },
    ]), []);

    // Fully scheduled slots are quiet.
    assert.deepStrictEqual(unscheduledSponsorPostSlots([
      { templateTaskRef: 'confirm-sponsor-copy-ready', status: 'done' },
      { templateTaskRef: 'schedule-sponsorship-linkedin', status: 'done' },
      { templateTaskRef: 'schedule-sponsorship-twitter', status: 'done' },
    ]), []);
  });
});

describe('sponsor-post schedule guards and check', () => {
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  let issueNumber = 900;

  const invoke = (method: string, path: string, body?: unknown) =>
    handler({ httpMethod: method, path, headers: {}, queryStringParameters: {}, body: body === undefined ? null : JSON.stringify(body) }, {});
  const data = (response: { body: string }) => JSON.parse(response.body);

  async function newsletterIssue(kind: 'weekly' | 'standalone') {
    const created = await invoke('POST', '/api/newsletter-issues', {
      kind, publicationDate: addDays(today, 10), issueNumber: issueNumber++, slots: { primary: {}, secondary: {} },
    });
    assert.equal(created.statusCode, 201, created.body);
    const issue = data(created);
    assert.ok(issue.cardId, 'the issue is due, so it has a Card');
    return issue;
  }

  async function taskRefs(cardId: string) {
    const tasks = await listTasksByCard(client, cardId);
    return new Map(tasks.map((task) => [task.templateTaskRef, task]));
  }

  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    process.env.SKIP_AUTH = 'true';
    handler = (await import('../src/handler')).handler;
    await createUserWithId(client, 'orin-user', { name: 'Orin', email: 'orin@datatalks.club', role: 'admin' });
    await createTemplate(client, {
      name: 'Newsletter',
      type: 'newsletter',
      cardTitle: '{date} · #{issue} · {sponsors}',
      taskDefinitions: [
        { refId: 'confirm-sponsor-copy-ready', description: 'Confirm copy ready', offsetDays: 0 },
        {
          refId: 'schedule-sponsorship-linkedin', description: 'Schedule LinkedIn', offsetDays: 0,
          dependsOn: ['confirm-sponsor-copy-ready'],
          validation: { skipClosure: { allowedStatuses: ['not sponsored this week'], requires: ['comment'] } },
        },
        {
          refId: 'schedule-sponsorship-twitter', description: 'Schedule X', offsetDays: 0,
          dependsOn: ['confirm-sponsor-copy-ready'],
          validation: { skipClosure: { allowedStatuses: ['not sponsored this week'], requires: ['comment'] } },
        },
      ],
    });
  });
  after(async () => {
    await stopLocal();
  });

  it('refuses to skip or skip-close a schedule task once the materials are approved', async () => {
    const issue = await newsletterIssue('weekly');
    const refs = await taskRefs(issue.cardId);
    const confirm = refs.get('confirm-sponsor-copy-ready')!;
    const linkedin = refs.get('schedule-sponsorship-linkedin')!;

    const confirmed = await invoke('PUT', `/api/tasks/${confirm.id}`, {
      status: 'done', comment: 'Copy and graphics approved', expectedVersion: confirm.version,
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);

    const skipped = await invoke('POST', `/api/tasks/${linkedin.id}/actions/skip`, {
      expectedVersion: linkedin.version, reason: 'not sponsored this week',
    });
    assert.equal(skipped.statusCode, 400, skipped.body);
    assert.match(data(skipped).error, /sponsor materials are approved \(confirm-sponsor-copy-ready is done\)/);
    assert.match(data(skipped).error, /Typefully/);

    const doneViaNote = await invoke('PUT', `/api/tasks/${linkedin.id}`, {
      status: 'done', comment: 'not sponsored this week', expectedVersion: linkedin.version,
    });
    assert.equal(doneViaNote.statusCode, 400, doneViaNote.body);
    assert.match(data(doneViaNote).error, /sponsor materials are approved/);

    // A real completion with the post link still goes through.
    const scheduled = await invoke('PUT', `/api/tasks/${linkedin.id}`, {
      status: 'done', link: 'https://www.linkedin.com/posts/synthetic-1', expectedVersion: linkedin.version,
    });
    assert.equal(scheduled.statusCode, 200, scheduled.body);
    assert.equal(data(scheduled).status, 'done');
  });

  it('still allows the skip while the materials are not approved', async () => {
    const issue = await newsletterIssue('weekly');
    const refs = await taskRefs(issue.cardId);
    const twitter = refs.get('schedule-sponsorship-twitter')!;
    const skipped = await invoke('POST', `/api/tasks/${twitter.id}/actions/skip`, {
      expectedVersion: twitter.version, reason: 'not sponsored this week',
    });
    assert.equal(skipped.statusCode, 200, skipped.body);
    assert.equal(data(skipped).status, 'skipped');
  });

  it('alerts Orin while approved posts are unscheduled, once, and closes when scheduled', async () => {
    const issue = await newsletterIssue('weekly');
    const refs = await taskRefs(issue.cardId);
    const confirm = refs.get('confirm-sponsor-copy-ready')!;
    const confirmed = await invoke('PUT', `/api/tasks/${confirm.id}`, {
      status: 'done', comment: 'Copy and graphics approved', expectedVersion: confirm.version,
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    sent.length = 0;

    const flagged = await runNewsletterSponsorPostCheck(client, new Date(), { sendEmail: stubSend });
    const found = flagged.issues.find((item) => item.issueId === issue.id);
    assert.ok(found, 'the approved-but-unscheduled issue is flagged');
    assert.deepStrictEqual(found!.slots.map((slot) => slot.slot), ['primary']);
    assert.deepStrictEqual(found!.slots[0].openScheduleRefs, ['schedule-sponsorship-linkedin', 'schedule-sponsorship-twitter']);
    assert.strictEqual(flagged.emailsSent >= 1, true);
    const emailed = sent.filter((email) => email.taskId === `newsletter-sponsor-posts-${issue.id}-${issue.publicationDate}`);
    assert.strictEqual(emailed.length, 1, 'exactly one email for this issue');
    assert.deepStrictEqual(emailed[0].to, ['orin@datatalks.club']);
    assert.match(emailed[0].subject, /Sponsor posts not scheduled/);
    assert.match(emailed[0].body, /182343/);
    const checkTask = await getTaskConsistent(client, `newsletter-sponsor-posts-${issue.id}-${issue.publicationDate}`);
    assert.strictEqual(checkTask?.status, 'todo');
    assert.strictEqual(checkTask?.assigneeId, 'orin-user');

    // A second run reuses the Task and does not email again.
    const before = sent.length;
    const again = await runNewsletterSponsorPostCheck(client, new Date(), { sendEmail: stubSend });
    assert.strictEqual(sent.length, before, 'no repeat email while the same Task stays open');
    assert.ok(again.issues.find((item) => item.issueId === issue.id)?.slots.length);

    // Scheduling both posts closes the check without further email.
    const open = await taskRefs(issue.cardId);
    for (const ref of ['schedule-sponsorship-linkedin', 'schedule-sponsorship-twitter']) {
      const current = open.get(ref)!;
      const done = await invoke('PUT', `/api/tasks/${current.id}`, {
        status: 'done', link: `https://posts.example/${ref}`, expectedVersion: current.version,
      });
      assert.equal(done.statusCode, 200, done.body);
    }
    const secured = await runNewsletterSponsorPostCheck(client, new Date(), { sendEmail: stubSend });
    assert.strictEqual(secured.emailsSent, 0);
    assert.strictEqual((await getTaskConsistent(client, `newsletter-sponsor-posts-${issue.id}-${issue.publicationDate}`))?.status, 'done');
    assert.ok(!secured.issues.find((item) => item.issueId === issue.id)?.slots.length);
  });

  it('stays quiet when the materials are not approved', async () => {
    const issue = await newsletterIssue('weekly');
    sent.length = 0;
    const run = await runNewsletterSponsorPostCheck(client, new Date(), { sendEmail: stubSend });
    const found = run.issues.find((item) => item.issueId === issue.id);
    assert.ok(!found || found.slots.length === 0, 'no finding without materials approval');
    assert.strictEqual(found?.taskId, null);
    assert.ok(!sent.some((email) => email.taskId === `newsletter-sponsor-posts-${issue.id}-${issue.publicationDate}`));
  });
});
