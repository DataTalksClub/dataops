/**
 * Every automation that runs on a schedule or fires on its own, in one
 * hardcoded list. It exists so people can see what runs without them: what it
 * does, when, where, and the settings it reads.
 *
 * The list is deliberately not generic. Each entry names the schedule that
 * infrastructure (or a GitHub workflow) actually declares; a test holds the
 * Lambda schedules to `infra/template.full.yaml` so the two cannot drift.
 *
 * `settings` name workspace settings (`db/workspaceSettings.ts`) that the
 * automation itself reads, so editing one here changes what the job does.
 * Values that are not really configurable get no setting.
 */

export type AutomationSchedule =
  /** A cron expression: EventBridge `cron(M H * * ? *)` or a 5-field GitHub cron, both in UTC. */
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; minutes: number }
  | { kind: 'event'; trigger: string };

/** Where an automation's last run can be read from, if anywhere. */
export type AutomationRunSource =
  /** Recorded by the job itself (`automations/runs.ts`). */
  | 'recorded'
  /** The knowledge worker's `jobs/<job>/success.json` checkpoint: successes only. */
  | 'knowledge-checkpoint'
  | 'none';

export interface AutomationSettingSpec {
  /** Workspace settings field the automation reads. */
  key: string;
  label: string;
  description: string;
  kind: 'days' | 'day-list';
}

export interface AutomationDefinition {
  id: string;
  name: string;
  description: string;
  /** The runner: a Lambda in the application stack, or a GitHub workflow. */
  runsIn: string;
  /** Internal plumbing (exports, backups, knowledge sync): shown collapsed as system jobs. */
  system?: boolean;
  /** Logical id of the schedule in `infra/template.full.yaml`, for scheduled Lambdas. */
  infraSchedule?: string;
  schedule: AutomationSchedule;
  runSource: AutomationRunSource;
  /** Where to see its runs when the portal cannot (a GitHub workflow). */
  link?: string;
  settings: AutomationSettingSpec[];
}

const DAILY_JOB = 'Daily job (backend Lambda)';
export const DAILY_JOB_SCHEDULE: AutomationSchedule = { kind: 'cron', expression: 'cron(0 6 * * ? *)' };
/** Shared by the sponsor alerts and the email suggestions, which chase on the same days. */
const SPONSOR_REMINDER_SETTINGS: AutomationSettingSpec[] = [
  {
    key: 'sponsorMaterialsReminderDays',
    label: 'Materials reminders',
    description: 'Days before publication to chase missing sponsor materials.',
    kind: 'day-list',
  },
  {
    key: 'sponsorFollowUpDays',
    label: 'Performance follow-up',
    description: 'Days after publication that the performance follow-up is due.',
    kind: 'days',
  },
];
const KNOWLEDGE_REPO_WORKFLOWS = 'https://github.com/DataTalksClub/dataops-knowledge/actions/workflows';

export const AUTOMATIONS: readonly AutomationDefinition[] = Object.freeze([
  {
    id: 'recurring-tasks',
    name: 'Recurring tasks',
    description: 'Creates the Tasks of every active recurring schedule whose cadence matches the day. A schedule date that falls on a Saturday or Sunday in Berlin creates its one Task on the following Monday instead.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'automatic-template-cards',
    name: 'Automatic template Cards',
    description: 'Creates a Card from each Template set to trigger automatically, on the days its schedule matches. Each Template sets its own schedule and lead days. A schedule date on a Saturday or Sunday in Berlin creates its Card on the following Monday, and a Card whose anchor date (schedule date plus lead days) falls on a weekend is anchored on the Monday, its Tasks dated from that Monday.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'newsletter-cards',
    name: 'Newsletter Cards',
    description: 'Creates the Card of each upcoming newsletter issue a set number of days before the issue goes out, earlier when the Template has a Task due further ahead.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: [{
      key: 'newsletterCardLeadDays',
      label: 'Lead time',
      description: 'Days before the issue date that its Card is created.',
      kind: 'days',
    }],
  },
  {
    id: 'newsletter-send-gates',
    name: 'Newsletter send gates',
    description: 'Friday check (next Monday issue scheduled in Relay, or an urgent Task to Orin), Sunday 18:00 Berlin hard gate (one dedicated approval message to Alexey when approval, test receipt or schedule is missing), Monday morning alarm, and the stale-date lint that checks draft content against the send date and time. Friday and Monday ride the daily job; Sunday evenings have their own hourly tick.',
    runsIn: 'Backend Lambda',
    infraSchedule: 'BackendFunctionNewsletterSendGates',
    schedule: { kind: 'cron', expression: 'cron(0 15-19 ? * SUN *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'sponsor-finance-alerts',
    name: 'Sponsor finance alerts',
    description: 'Creates and resolves the sponsor invoice tasks and overdue-payment follow-up tasks in the Queue.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'sponsor-communication-suggestions',
    name: 'Sponsor email suggestions',
    description: 'Drafts sponsor emails for review: booking confirmations, materials reminders, publication-live notes and performance follow-ups.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: SPONSOR_REMINDER_SETTINGS,
  },
  {
    id: 'calendar-hold-expiry',
    name: 'Calendar hold expiry',
    description: 'Releases tentative calendar holds whose 7-day TTL has passed, deletes their Google (Proposal) blocks, and surfaces a follow-up task for Orin without emailing the guest.',
    runsIn: DAILY_JOB,
    infraSchedule: 'BackendFunctionDailyBackendCron',
    schedule: DAILY_JOB_SCHEDULE,
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'guest-reminders',
    name: 'Guest reminders',
    description: 'Reminds each guest 7 days before the event, sends a heads-up 24 hours before the start, and sends their private Zoom link 3 hours before the start. The week-before reminder and heads-up ask guests to confirm when they have yet to accept the calendar invite. The heads-up also alerts Orin when the RSVP is outstanding. Each send closes its own Task with the Gmail message ID. A blocked Task surfaces in the queue and can page the dev alert channel.',
    runsIn: 'Backend Lambda',
    infraSchedule: 'BackendFunctionGuestReminders',
    schedule: { kind: 'interval', minutes: 15 },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'promotion-reconcile',
    name: 'Promotion sync & auto-dispatch',
    description: 'Reconciles linked Typefully drafts (edits, reschedules, publish receipts, missing drafts), imports native-only Typefully schedules into DataOps, and dispatches approved auto-email promo units through the email outbox.',
    runsIn: 'Backend Lambda',
    infraSchedule: 'BackendFunctionPromotionReconcile',
    schedule: { kind: 'interval', minutes: 10 },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'ecb-rates-refresh',
    name: 'ECB exchange rates',
    description: 'Stores each day\'s ECB euro reference rates for the currencies the books use, so Finance and Bookkeeping convert amounts without waiting for the ECB.',
    runsIn: 'Backend Lambda',
    system: true,
    infraSchedule: 'BackendFunctionEcbRatesRefresh',
    schedule: { kind: 'cron', expression: 'cron(30 15,19 * * ? *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'purge-signing-trash',
    name: 'Signing document trash retention',
    description: 'Removes standalone signing documents and their stored files after 60 days in trash.',
    runsIn: 'Backend Lambda',
    system: true,
    infraSchedule: 'BackendFunctionDailySigningTrashPurge',
    schedule: { kind: 'cron', expression: 'cron(15 7 * * ? *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'execution-export',
    name: 'Execution data export',
    description: 'Exports Cards, Tasks, Templates and the rest of the execution data as a portable archive to the retained archive bucket.',
    runsIn: 'Backend Lambda',
    system: true,
    infraSchedule: 'BackendFunctionDailyBackendExport',
    schedule: { kind: 'cron', expression: 'cron(30 8 * * ? *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'dynamo-backup',
    name: 'DynamoDB backup',
    description: 'Dumps every DataOps DynamoDB table to the retained archive bucket.',
    runsIn: 'Backend Lambda',
    system: true,
    infraSchedule: 'BackendFunctionDailyDynamoBackup',
    schedule: { kind: 'cron', expression: 'cron(0 9 * * ? *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'dynamo-pitr-check',
    name: 'DynamoDB PITR guard',
    description: 'Verifies point-in-time recovery is on for every DataOps and Dapier table, and emails dev@dtcdev.click via the shared operator alarm topic when it is not.',
    runsIn: 'Backend Lambda',
    system: true,
    infraSchedule: 'BackendFunctionDailyDynamoPitrCheck',
    schedule: { kind: 'cron', expression: 'cron(0 7 * * ? *)' },
    runSource: 'recorded',
    settings: [],
  },
  {
    id: 'knowledge-backup',
    name: 'Knowledge backup',
    description: 'Copies every published knowledge file version to the knowledge backup bucket.',
    runsIn: 'Knowledge worker Lambda',
    system: true,
    infraSchedule: 'KnowledgeWorkerFunction.DailyKnowledgeBackup',
    schedule: { kind: 'cron', expression: 'cron(0 3 * * ? *)' },
    runSource: 'knowledge-checkpoint',
    settings: [],
  },
  {
    id: 'knowledge-publish',
    name: 'Knowledge publish',
    description: 'Validates the knowledge repository and publishes the files that differ from DataOps; its scheduled mirror job carries prod-ahead web edits into Git.',
    runsIn: 'GitHub Actions, dataops-knowledge',
    system: true,
    schedule: { kind: 'event', trigger: 'Push to main, daily schedule' },
    runSource: 'none',
    link: `${KNOWLEDGE_REPO_WORKFLOWS}/validate.yml`,
    settings: [],
  },
  {
    id: 'knowledge-repo-backup',
    name: 'Knowledge repository backup',
    description: 'Zips the knowledge repository and uploads it to S3 when the commit changed since the last backup; a daily freshness check pages the operator topic when repository commits stop being backed up.',
    runsIn: 'GitHub Actions, dataops-knowledge',
    system: true,
    schedule: { kind: 'cron', expression: '17 3 * * *' },
    runSource: 'none',
    link: `${KNOWLEDGE_REPO_WORKFLOWS}/backup-to-s3.yml`,
    settings: [],
  },
] satisfies AutomationDefinition[]);

export function automationById(id: string): AutomationDefinition | undefined {
  return AUTOMATIONS.find((automation) => automation.id === id);
}
