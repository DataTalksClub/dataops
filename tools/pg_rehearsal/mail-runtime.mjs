import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../../backend/src');
const require = createRequire(import.meta.url);

// Dependencies outside the synthetic route must either return an empty fixture
// or fail before any access to a service. The actual Gmail client uses its own
// fetch injection seam, which keeps MIME and ambiguity classification in scope.
const forbidden = "throw new Error('Unexpected non-fixture mail dependency')";
const mocks = {
  'calendar/dapierBroker': `
    export const DAPIER_AGENT = 'mail-rehearsal';
    export const DAPIER_BASE_URL = 'https://broker.example.invalid';
    export const CREDENTIAL_OPERATOR_HINT = 'Synthetic only';
    export function readDapierCredential() { ${forbidden} }
  `,
  'crmWorkspace/reads': `export function queryTargetMessages() { ${forbidden} }`,
  'db/client': 'export const usesLocalTransactionEmulation = () => false;',
  'db/sponsorCrm': `
    export function getCrmRecord() { ${forbidden} }
    export function listCrmRecords() { ${forbidden} }
  `,
  'db/tasks': `
    export function getTaskConsistent() { ${forbidden} }
    export function updateTask() { ${forbidden} }
  `,
  'docs/knowledgeStore': `
    export function createKnowledgeStore() { ${forbidden} }
    export function knowledgeStoreConfigFromEnv() { ${forbidden} }
  `,
  'emailQueue/attachments': `
    export const ATTACHMENT_FORBIDDEN = 'attachment_forbidden';
    export function resolveAttachments(_db, input) {
      if (input?.length) { ${forbidden} }
      return { ok: true, value: [] };
    }
    export function loadAttachments(_db, item) {
      return resolveAttachments(_db, item.content.attachments);
    }
    export function missingAttachment(db, item) {
      loadAttachments(db, item);
      return null;
    }
  `,
  'emailQueue/backlogTask': `
    export const OUTBOX_BACKLOG_TASK_ID = 'synthetic-mail-backlog';
    export const syncOutboxBacklogTask = async () => null;
  `,
  'identity/actor': `
    export const resolveInteractiveActor = async () => ({
      ok: true, actor: { id: 'synthetic-mail-operator', isAdmin: true },
    });
  `,
  'routes/sponsorCrm': `export function handleSponsorCrmRoutes() { ${forbidden} }`,
  'sponsorCommunications/repositoryConfig': 'export const getCurrentConfig = async () => null;',
  'sponsorCommunications/repository': `export function getSponsorItem() { ${forbidden} }`,
  'sponsorCommunications/core': `export function suppressionKey() { ${forbidden} }`,
  'sponsorCommunications/secrets': `export function loadHmacKeyring() { ${forbidden} }`,
};

export async function loadMailRuntime() {
  const bundle = await build({
    stdin: {
      contents: `
        export { drainEmailQueue } from './emailQueue/drain';
        export { claimSendSlot, getEmailQueueItem, listEmailQueueRevisions,
          updateEmailQueueItem, readCapUsage } from './emailQueue/repository';
        export { addDays } from './relativeDates';
        export { berlinDay, outboxMessageId, sendMoment, SEND_LEASE_MS,
          MAX_SEND_ATTEMPTS } from './emailQueue/model';
        export { OPERATIONS_SENDER, DEFAULT_ORIN_GMAIL_CONNECTION_ID } from './identity/operatingIdentities';
        export { handleEmailQueueRoutes } from './routes/emailQueue';
        export { setSponsorDocEmailDepsForTests } from './sponsorDocs/emailDelivery';
        export { setKnowledgeEmailTemplateLoaderForTests } from './sponsorDocs/knowledgeEmailTemplate';
      `,
      resolveDir: src,
    },
    platform: 'node',
    bundle: true,
    packages: 'external',
    write: false,
    plugins: [{
      name: 'synthetic-mail-fixtures',
      setup(plugin) {
        plugin.onResolve({ filter: /^\./ }, ({ path, resolveDir }) => {
          const key = resolve(resolveDir, path).slice(src.length + 1);
          return Object.hasOwn(mocks, key) ? { path: key, namespace: 'mail-fixtures' } : undefined;
        });
        plugin.onLoad({ filter: /.*/, namespace: 'mail-fixtures' }, ({ path }) => ({ contents: mocks[path] }));
      },
    }],
  });
  const runtime = { exports: {} };
  const evaluate = runInThisContext(`(function (module, exports, require) {\n${bundle.outputFiles[0].text}\n})`);
  evaluate(runtime, runtime.exports, require);
  return runtime.exports;
}
