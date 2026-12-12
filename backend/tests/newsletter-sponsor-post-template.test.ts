/**
 * Newsletter sponsor-post template rule (t3009u, t3011u): sponsored posts are
 * scheduled as soon as the sponsor materials are approved, so every
 * schedule-sponsorship Task must wait on its slot's confirm-sponsor-copy-ready
 * (materials approved), never on the publication-live email, and must be due
 * on or before the send day rather than days after it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';

import { validateAuthoredTemplate } from '../src/templates/yamlTemplates';

type Task = Record<string, unknown>;

const task = (id: string, dependsOn: string[] = [], offsetDays = 0): Task => ({
  id,
  name: `Task ${id}`,
  schedule: { offset_days: offsetDays },
  instruction_doc_id: 'sop.synthetic.check',
  ...(dependsOn.length ? { depends_on: dependsOn } : {}),
});

const doc = (type: string, tasks: Task[]): Record<string, unknown> => ({
  type,
  name: 'Newsletter',
  trigger: { mode: 'manual' },
  tasks,
});

const confirm = (prefix = ''): Task => task(`${prefix}confirm-sponsor-copy-ready`, [`${prefix}coordinate-sponsor-copy`]);
const coordinate = (prefix = ''): Task => task(`${prefix}coordinate-sponsor-copy`, [`${prefix}email-sponsor`]);
const emailSponsor = (prefix = ''): Task => task(`${prefix}email-sponsor`);
const liveEmail = (prefix = ''): Task => task(`${prefix}send-email-sponsor-publication-live`);

const messages = (type: string, tasks: Task[]): string =>
  validateAuthoredTemplate(doc(type, tasks)).map((issue) => issue.message).join('\n');

describe('newsletter sponsor-post template rule', () => {
  it('rejects the old wait: publication-live dependency at +2 after the send', () => {
    const out = messages('newsletter', [
      emailSponsor(), coordinate(), confirm(), liveEmail(),
      task('schedule-sponsorship-linkedin', ['send-email-sponsor-publication-live'], 2),
      task('schedule-sponsorship-twitter', ['schedule-sponsorship-linkedin'], 2),
    ]);
    assert.match(out, /schedule-sponsorship-linkedin' must depend on 'confirm-sponsor-copy-ready'/);
    assert.match(out, /schedule-sponsorship-linkedin' must not depend on 'send-email-sponsor-publication-live'/);
    assert.match(out, /schedule-sponsorship-linkedin' must be due on or before the send.*not at \+2 after it/);
    assert.match(out, /schedule-sponsorship-twitter' must depend on 'confirm-sponsor-copy-ready'/);
    assert.match(out, /schedule-sponsorship-twitter' must be due on or before the send.*not at \+2 after it/);
  });

  it('accepts the fixed shape: approval trigger due on the send day', () => {
    const issues = validateAuthoredTemplate(doc('newsletter', [
      emailSponsor(), coordinate(), confirm(), liveEmail(),
      task('schedule-sponsorship-linkedin', ['confirm-sponsor-copy-ready'], 0),
      task('schedule-sponsorship-twitter', ['confirm-sponsor-copy-ready', 'schedule-sponsorship-linkedin'], 0),
    ]));
    assert.deepStrictEqual(issues, []);
  });

  it('applies to the stand-alone template too', () => {
    const out = messages('newsletter-standalone', [
      emailSponsor(), coordinate(), confirm(), liveEmail(),
      task('schedule-sponsorship-linkedin', ['send-email-sponsor-publication-live'], 2),
      task('schedule-sponsorship-twitter', ['schedule-sponsorship-linkedin'], 2),
    ]);
    assert.match(out, /must depend on 'confirm-sponsor-copy-ready'/);
    assert.match(out, /must be due on or before the send/);

    assert.deepStrictEqual(validateAuthoredTemplate(doc('newsletter-standalone', [
      emailSponsor(), coordinate(), confirm(), liveEmail(),
      task('schedule-sponsorship-linkedin', ['confirm-sponsor-copy-ready'], 0),
      task('schedule-sponsorship-twitter', ['confirm-sponsor-copy-ready'], 0),
    ])), []);
  });

  it('holds the secondary slot to the same trigger with secondary-prefixed refs', () => {
    const out = messages('newsletter', [
      emailSponsor('secondary-'), coordinate('secondary-'), confirm('secondary-'), liveEmail('secondary-'),
      task('secondary-schedule-sponsorship-linkedin', ['secondary-send-email-sponsor-publication-live'], 2),
      task('secondary-schedule-sponsorship-twitter', ['secondary-schedule-sponsorship-linkedin'], 2),
    ]);
    assert.match(out, /secondary-schedule-sponsorship-linkedin' must depend on 'secondary-confirm-sponsor-copy-ready'/);
    assert.match(out, /must not depend on 'secondary-send-email-sponsor-publication-live'/);
    assert.match(out, /must be due on or before the send/);

    assert.deepStrictEqual(validateAuthoredTemplate(doc('newsletter', [
      emailSponsor('secondary-'), coordinate('secondary-'), confirm('secondary-'), liveEmail('secondary-'),
      task('secondary-schedule-sponsorship-linkedin', ['secondary-confirm-sponsor-copy-ready'], 0),
      task('secondary-schedule-sponsorship-twitter', ['secondary-confirm-sponsor-copy-ready'], 0),
    ])), []);
  });

  it('leaves other templates alone', () => {
    assert.deepStrictEqual(validateAuthoredTemplate(doc('webinar', [
      task('send-email-sponsor-publication-live'),
      task('schedule-sponsorship-linkedin', ['send-email-sponsor-publication-live'], 2),
      task('schedule-sponsorship-twitter', ['schedule-sponsorship-linkedin'], 2),
    ])), []);
  });
});
