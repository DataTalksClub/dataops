# Document library

The Documents surface (`/documents`, `/documents/signing`) keeps
important operations records in one place so they are not lost in task
attachments, and surfaces the documents signed through the DataOps
e-sign flow next to them.

## Library

Library records live in the files table (`library: true`) with bytes under
`library/` in `TaskFilesBucket`, independent of any Task. The same table
and bucket already covered by DynamoDB backups, PITR and the portable
export archive cover the library; the Lambda role needs the `library/*`
grant in `infra/template.full.yaml`.

- Upload dedups by SHA-256: the same bytes return the existing record
  (`reused: true`) instead of a second object. Uploads cap at 4 MiB
  (Lambda payload parity with task files).
- Search by title/file text, filter by dossier (e.g. `azav`), document
  type, tag and lifecycle. Dossiers are free text; `general` is the default.
- `lifecycle` is `long-lived` for records with ongoing reference value and
  `task-only` for material specific to one task. Uploads and signed-contract
  filings default to `long-lived`; task-file filings default to `task-only`.
  Edit the field in the Library or use `dataops library set-lifecycle`.
  Lifecycle labels do not schedule deletion or change archive status.
- Archive is reversible: the object, its links and backups are kept and
  the record stays readable by id. Nothing deletes library records.
- `GET /:id/verify` recomputes the SHA-256 of the stored bytes against
  the recorded hash — the retention evidence. `GET /:id/preview` mints an
  inline link for PDF/image/text types; downloads stay attachments.
- Filing copies bytes: `POST /file-from-task` (task file stays untouched,
  original links keep working) and `POST /file-from-contract` (files the
  signed PDF once per contract; retries reuse the record, the audit trail
  stays on `GET /api/contracts/:id/audit`).

API base: `/api/document-library`. CLI parity: `dataops library ...`
(list, show, set-lifecycle, upload, download, verify, archive, restore,
file-from-task, file-from-contract). The CLI verifies size and SHA-256
before writing any download.

## Signing

The Signing tab uses the shared contracts API
(`POST /api/contracts/esign`, send/verify/audit/PDF): dry run
first, explicit send, expiring single-use links, no parallel signer
service. Tests and rehearsals must use a test signer; never a real
address. Completed PDFs can be filed into the library from the tab.
