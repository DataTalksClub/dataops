import type { EventPolicy } from './events/policy';
import type { EpisodeStage, EpisodeStageRefs } from './podcast/cardStatus';

// --- Task ---

/**
 * `skipped` resolves a Task as not applicable without doing it. It always
 * carries `skipReason`, `skippedAt`, and `skippedBy`. An operator skips with a
 * reason; a reviewed Template update skips Tasks its new version removed.
 */
export type TaskStatus = 'todo' | 'waiting' | 'done' | 'skipped';
export type ProofRequirementType = 'url' | 'file' | 'artifact' | 'comment' | 'external-status';
/**
 * Whether doing the work needs an interactive browser: `'required'`, or
 * `'headless'` when the whole Task can finish without one. An absent value is
 * an honest "not classified" and is never treated as headless-safe (see
 * browserRequirement.ts).
 */
export type BrowserRequirement = 'required' | 'headless';
export type WorkflowStage = 'preparation' | 'announced' | 'after-event' | 'done' | string;

export interface ProofRequirement {
  type: ProofRequirementType;
  label?: string;
  required?: boolean;
}

export interface WorkflowPhase {
  id: string;
  name: string;
  stage?: WorkflowStage;
  entryCriteria?: string[];
  exitCriteria?: string[];
  allowedNextPhaseIds?: string[];
}

export interface ArtifactRef {
  artifactId: string;
  type?: string;
  title?: string;
  storageUri?: string;
  status?: string;
}

export type ArtifactType =
  | 'podcast-doc'
  | 'transcript'
  | 'recording'
  | 'report'
  | 'invoice'
  | 'event-page'
  | 'assistant-output'
  | 'external-link'
  | 'other';

export type ArtifactStatus = 'draft' | 'needs-review' | 'approved' | 'rejected' | 'archived' | 'superseded';
export type ArtifactStorageProvider = 's3' | 'dropbox' | 'google-drive' | 'github' | 'external-url' | 'local-dev' | 'unknown';
export type ArtifactDataClass = 'public' | 'internal' | 'private' | 'sensitive';
export type ArtifactSourceType = 'manual-link' | 'manual-upload' | 'assistant-output' | 'import' | 'migration' | 'system';

export interface ArtifactRecord {
  id: string;
  type: ArtifactType | string;
  title: string;
  description?: string;
  status: ArtifactStatus;
  storageProvider: ArtifactStorageProvider;
  storageUri: string;
  filename?: string;
  contentType?: string;
  checksum?: string;
  sizeBytes?: number;
  visibility?: ArtifactDataClass;
  dataClass: ArtifactDataClass;
  taskId?: string;
  cardId?: string;
  fileId?: string;
  sourceType: ArtifactSourceType;
  createdBy?: string;
  reviewedBy?: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface IntakeRef {
  intakeItemId: string;
  source?: IntakeSource;
  title?: string;
  status?: IntakeStatus;
}

export type IntakeSource = 'telegram' | 'email' | 'manual' | 'file' | 'link' | 'import' | 'assistant' | 'unknown';
export type IntakeStatus = 'new' | 'triaged' | 'attached' | 'converted' | 'ignored' | 'duplicate' | 'blocked' | 'archived';
export type IntakePriority = 'low' | 'normal' | 'high' | 'urgent';
export type IntakeDataClass = 'public' | 'internal' | 'private' | 'sensitive';

export interface IntakeSourceActor {
  name?: string;
  handle?: string;
  email?: string;
  chatId?: string;
  userId?: string;
  metadata?: Record<string, unknown>;
}

export interface IntakeLinkRef {
  url: string;
  title?: string;
  normalizedUrl?: string;
  type?: string;
  safetyStatus?: 'unchecked' | 'safe' | 'blocked' | 'redacted' | string;
}

export interface IntakeFileRef {
  fileId?: string;
  filename?: string;
  storageUri?: string;
  storageProvider?: string;
  contentType?: string;
  checksum?: string;
  sizeBytes?: number;
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface IntakeHistoryEvent {
  id: string;
  action: string;
  actorId?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface IntakeItem {
  id: string;
  source: IntakeSource;
  sourceMessageId?: string;
  sourceThreadId?: string;
  sourceReceivedAt: string;
  createdAt: string;
  updatedAt: string;
  triagedAt?: string;
  archivedAt?: string;
  createdBy?: string;
  triagedBy?: string;
  ownerId?: string;
  assigneeId?: string;
  status: IntakeStatus;
  title: string;
  summary: string;
  bodyRef?: string;
  sourceActor?: IntakeSourceActor;
  receivedChannels: string[];
  linkRefs: IntakeLinkRef[];
  fileRefs: IntakeFileRef[];
  artifactRefs: ArtifactRef[];
  taskIds: string[];
  cardIds: string[];
  duplicateOfIntakeItemId?: string;
  relatedIntakeItemIds: string[];
  tags: string[];
  priority: IntakePriority;
  dataClass: IntakeDataClass;
  metadata?: Record<string, unknown>;
  resolutionReason?: string;
  blockedReason?: string;
  waitingFor?: string;
  followUpAt?: string;
  lastFollowUpAt?: string;
  history: IntakeHistoryEvent[];
}

export interface AuditEventRef {
  auditEventId: string;
  action?: string;
  createdAt?: string;
}

export type TaskHistoryAction =
  | 'waiting-started'
  | 'follow-up-sent'
  | 'response-received'
  | 'unblocked'
  | 'wait-resolved'
  | 'snoozed'
  | 'unsnoozed'
  | 'noted'
  | 'scheduled'
  | 'completed'
  | 'reopened'
  | 'skipped'
  | 'unskipped'
  | 'template-retired'
  | 'template-restored'
  | 'checklist-item-checked'
  | 'checklist-item-unchecked';

export interface TaskHistoryEvent {
  id: string;
  taskId: string;
  cardId?: string;
  action: TaskHistoryAction;
  checklistItemId?: string;
  actorId?: string;
  channel?: string;
  waitingFor?: string;
  followUpAt?: string;
  previousFollowUpAt?: string;
  note?: string;
  /** Set on a payment wait/snooze that deliberately sent nothing (see paymentTaskGuard); never a chase. */
  noSendKind?: string;
  noSendReason?: string;
  createdAt: string;
}

/** A supporting link of a Task, stored clean; `label` is absent for a bare URL. */
export interface TaskMaterial {
  url: string;
  label?: string;
}

/** One copied, independently actionable row in an ad-hoc Task checklist. */
export interface TaskChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  /** The SOP or other process document specific to this checklist row. */
  instructionDocId?: string;
  instructionStepId?: string;
  /** Step in the checklist source from which this row was copied. */
  sourceStepId?: string;
  checkedAt?: string;
  checkedBy?: string;
  link?: string;
  note?: string;
}

/** One entry of a Task's append-only notes log: who wrote what, when. */
export interface TaskNote {
  id: string;
  text: string;
  authorId?: string;
  createdAt: string;
}

export type TaskSubjectType = 'sponsor-deal' | 'sponsor-company' | 'sponsor-person' | 'tuition-agreement' | 'plan';

export interface TaskSubject {
  type: TaskSubjectType;
  id: string;
}

export type GuestReminderSectionKey = 'week-before' | 'day-before' | 'day-of';

/** Claim, delivery and blocker record of one automated guest reminder. */
export interface GuestReminderState {
  section: GuestReminderSectionKey;
  /** Confirmed event start ISO instant this reminder state belongs to. */
  occurrenceStart?: string;
  /**
   * `sending`: claimed, outcome not yet recorded;
   * `blocked`: a fact is missing and nothing was sent;
   * `skipped`: window elapsed or guest-less for this occurrence;
   * `superseded-occurrence`: unsent occurrence Task retired when the event moved to another slot.
   */
  state: 'sending' | 'sent' | 'blocked' | 'skipped' | 'superseded-occurrence';
  /** RFC 5322 Message-ID of the reminder, so a retry can ask Gmail whether it already went out. */
  messageIdHeader: string;
  claimedAt?: string;
  gmailMessageId?: string;
  /** An RSVP notice was attempted, with its Gmail receipt once confirmed. */
  rsvpNotice?: { gmailMessageId?: string };
  threadId?: string;
  sentAt?: string;
  blockers?: string[];
  blockedAt?: string;
  /** New event start ISO instant that superseded an unsent occurrence Task. */
  supersededByOccurrence?: string;
  /** Fingerprint of the blockers last noted on the Task and of the last alert email. */
  notedFingerprint?: string;
  alertedFingerprint?: string;
}

export interface Task {
  /** CRM provenance of a historical Task moved to a sponsored-post Card. */
  adoptedSponsorDealId?: string;
  /** Hard prerequisite retained by the historical adoption of a publication Task. */
  adoptedPublicationGateTaskId?: string;
  id: string;
  /** Monotonic optimistic-concurrency token. */
  version: number;
  description: string;
  /** Civil `YYYY-MM-DD` day, or `UNDATED_TASK_DATE` for a plan Task nobody has scheduled yet. */
  date: string;
  status: TaskStatus;
  source?: string;
  comment?: string | null;
  /** Append-only notes: every note ever added, oldest first. `comment` stays the latest. */
  notesLog?: TaskNote[];
  /** Server-owned claim and delivery evidence for one podcast first-contact send. */
  podcastFirstContact?: {
    holdId: string;
    docId: string;
    recipient: string;
    state: 'sending' | 'sent' | 'deferred';
    claimedAt: string;
    delivery?: import('./sponsorDocs/emailDelivery').SponsorDocEmailDelivery;
    attempts?: Array<{ claimedAt: string; delivery: import('./sponsorDocs/emailDelivery').SponsorDocEmailDelivery }>;
  };
  /** Server-owned state of an automation-owned guest reminder Task; see guestReminders/run.ts. */
  guestReminder?: GuestReminderState;
  /** Sponsor email route copied from the newsletter slot booking; set on the sponsor send Tasks. */
  sponsorRoute?: import('./db/newsletterIssues').SponsorEmailRoute;
  /** The email outbox backlog state this Task was last derived from; see emailQueue/backlogTask.ts. */
  outboxBacklogState?: string;
  /** Newsletter send-gate derivation marker (`<gate>:<issueId>:<sendDay>`); see newsletter/sendGateAlerts.ts. */
  newsletterSendGateKey?: string;
  /** When this Task's gate email went out; a gate emails once per issue and send day. */
  newsletterSendGateEmailedAt?: string;
  waitingFor?: string;
  followUpAt?: string;
  followUpChannel?: string;
  /** Civil date the Task stays out of the today/overdue queue until (then it returns). */
  snoozedUntil?: string;
  /** Why the Task was snoozed; present exactly when snoozedUntil is set. */
  snoozeReason?: string;
  /** UTC instant the Task must not surface before; hidden from queue views until then. */
  notBeforeAt?: string;
  completedBy?: string;
  completedAt?: string;
  /** Why the Task does not apply; present exactly when status is `skipped`. */
  skipReason?: string;
  skippedAt?: string;
  skippedBy?: string;
  proofRequirement?: ProofRequirement;
  externalStatus?: string;
  instructionsUrl?: string;
  instructionDocId?: string;
  instructionStepId?: string;
  /** Checklist source copied into this Task; items remain a snapshot if the KB changes. */
  checklistDocId?: string;
  checklistItems?: TaskChecklistItem[];
  phase?: string;
  /** Required resource ids (see resources/vocabulary.ts) needed to do this Task. */
  requires?: string[];
  /** Whether this Task needs an interactive browser; absent is not classified. */
  browserRequirement?: BrowserRequirement;
  /**
   * Ids of prerequisite Tasks on the same Card. This Task cannot be completed
   * until every one of them is resolved: `done` or `skipped`.
   */
  dependsOn?: string[];
  validation?: string | Record<string, unknown>;
  link?: string;
  /** Supporting links (a message template, a how-to video); never pasted into `description`. */
  materials?: TaskMaterial[];
  requiredLinkName?: string;
  requiresFile?: boolean;
  /** When true, the Task cannot be marked done until its Card links at least one calendar invite. */
  requiresCalendarInvite?: boolean;
  assigneeId?: string;
  createdBy?: string;
  tags?: string[];
  cardId?: string;
  /** What a Task outside any Card is about (a sponsor deal or company); never set with `cardId`. */
  subject?: TaskSubject;
  /** Ad-hoc queue item this Task was materialized from (`q-...`); set only by the queue. */
  queueItemId?: string;
  templateId?: string;
  templateTaskRef?: string;
  templateOffsetDays?: number;
  templateTaskOrder?: number;
  /** Template projection used for the last reviewed application to this Task. */
  templateVersion?: number;
  templateSourceRevision?: string;
  templateDefinitionSnapshot?: TemplateTaskDefinitionSnapshot;
  templateRetiredAt?: string;
  templateRetiredReason?: 'removed' | 'completed-modified';
  isMilestone?: boolean;
  /** Source documents inherited from the runtime template at instantiation. */
  sourceDocIds?: string[];
  stageOnComplete?: string;
  recurringConfigId?: string;
  /** Another Card this Task is carried out by (a course's "Workshop 2" Task links that workshop's Card). */
  linkedCardId?: string;
  artifactRefs?: ArtifactRef[];
  intakeRefs?: IntakeRef[];
  auditEventRefs?: AuditEventRef[];
  taskHistory: TaskHistoryEvent[];
  createdAt: string;
  updatedAt: string;
}

// --- File ---

export const LIBRARY_LIFECYCLES = ['long-lived', 'task-only'] as const;
export type LibraryLifecycle = (typeof LIBRARY_LIFECYCLES)[number];

export interface FileRecord {
  id: string;
  taskId: string;
  cardId?: string;
  filename: string;
  category: 'image' | 'invoice' | 'document';
  tags?: string[];
  /** Document library only: dossier (folder) and document type labels, and the bare SHA-256 of the bytes. */
  dossier?: string;
  docType?: string;
  lifecycle?: LibraryLifecycle;
  sha256?: string;
  storagePath: string;
  storageProvider?: 'local-dev' | 's3' | 'dropbox' | 'google-drive' | 'external-url' | 'unknown';
  storageUri?: string;
  contentType?: string;
  checksum?: string;
  sizeBytes?: number;
  createdAt: string;
}

// --- Card ---

export interface CardLink {
  name: string;
  url: string;
}

/**
 * One Google Calendar event linked to a Card. DataOps creates and moves
 * entries when a Card event time changes. Hand linking is reserved for
 * adopting existing events. Entries are unique per (calendar, event id).
 */
export interface CardCalendarInvite {
  eventId: string;
  calendar: string;
  url?: string;
  label?: string;
  createdAt?: string;
  createdBy?: string;
  /** When Google reported the event gone (404/410 or cancelled); a stale invite proves nothing. */
  staleAt?: string;
}

export interface CardQnaQuestion {
  questionId: string;
  text: string;
  authorName: string | null;
  status: string;
  score: number;
  pinned: boolean;
  createdAt: string;
  answeredAt: string | null;
}
export interface CardQna {
  roomId: string;
  slug: string;
  url: string;
  presentUrl: string;
  createdAt: string;
  closedAt?: string;
  questionsSavedAt?: string;
  questions?: CardQnaQuestion[];
}
export interface CardTemplateTaskExclusion {
  /** Template task refs left out of the Card. */
  refs: string[];
  /** Why, written as the skip reason of an excluded Task that already existed. */
  reason: string;
}

/**
 * The Card's livestream opt-in, the business input DataOps sends to the
 * website. The website owns the livestream state machine and schedule;
 * DataOps only stores what was chosen and reads the state back.
 *
 * A new Card whose Template runs its events on Zoom starts with `auto`
 * (`defaultLivestream`); any other Card has none until an operator sets it.
 */
export interface CardLivestream {
  mode: 'off' | 'auto' | 'manual';
  privacy: 'public' | 'unlisted';
  /** Operator override of the Zoom meeting; absent means the meeting of the event's own Zoom link. */
  zoomMeetingId?: string;
  updatedBy: string;
  updatedAt: string;
}

export interface Card {
  /** Receipt of the historical workflow adoption, with the original CRM delivery identities. */
  sponsorPostAdoption?: { reviewToken: string; deliverableIds: string[]; gateTaskId?: string };
  /** Livestream opt-in; see CardLivestream. */
  livestream?: CardLivestream;
  titleReview?: import('./events/titleQuality').TitleReview;
  /**
   * The public DataTalks.Club listing text. Separate from the internal
   * `description`: only this field is ever sent to the website.
   */
  publicDescription?: string;
  /** Website speaker short keys shown on the public listing, each tied to a People register entry linked to this Card. */
  publicSpeakers?: { short: string; personId: string }[];
  /**
   * Set by the explicit first Publish. The Card is then synced to the website
   * listing automatically; sync status and retry live in its outbox row
   * (`SITEPUB#<cardId>`). `siteEventId`/`publicUrl` are filled once the listing exists or is adopted.
   */
  publicSite?: { requestedBy: string; requestedAt: string; mode: 'create' | 'adopt'; adoptPublicId?: number; siteEventId?: string; publicId?: number; publicUrl?: string };
  guestIntake?: { jobId: string; taskId: string; status: import('./events/guestIntakeStore').GuestIntakeStatus; skipEmail: boolean; recipient?: string; messageId?: string; sentAt?: string; startIso?: string; error?: string; calendarOnlySentAt?: string };
  id: string;
  /** Monotonic optimistic-concurrency token. */
  version: number;
  title?: string;
  description?: string | null;
  anchorDate?: string;
  /**
   * Cohort END date (date-only, Europe/Berlin semantics like `anchorDate`).
   * Required on Cards whose Template anchors any Task to END; START-anchored
   * Cards leave it absent.
   */
  endDate?: string;
  /** Every Card is instantiated from a Template; these fields record it. */
  templateId: string;
  /** Template projection used for the last reviewed application to this Card. */
  templateVersion: number;
  templateSourceRevision?: string;
  templateDefinitionSnapshot: TemplateCardDefinitionSnapshot;
  /** Source documents inherited from the runtime template at instantiation. */
  sourceDocIds?: string[];
  /** Optional task groups selected when the Card was created from its Template. */
  selectedOptionalGroups: string[];
  /** Values of the Template's count fields (`countFields`): how many times each repeated Task exists. */
  counts?: Record<string, number>;
  /**
   * Template Tasks this Card leaves out even though their group is selected
   * (an own-course newsletter slot drops the invoice and sponsor-email Tasks).
   * Set by the record that owns the Card; a Task depending on an excluded one
   * inherits that Task's prerequisites.
   */
  excludedTemplateTasks?: CardTemplateTaskExclusion;
  /**
   * Tasks on other Cards that link this Card (`Task.linkedCardId`). Written
   * with the link; a reader confirms each entry against its Task.
   */
  linkedFrom?: TaskCardBackReference[];
  /** People named by the Card: speakers and guests on event Cards. */
  people?: string[];
  /** CRM sponsor deal a sponsored-post Card is billed and delivered for; set at creation only. */
  dealId?: string;
  /** Main sponsor of a newsletter Card. */
  sponsor?: string;
  /** Additional sponsors beyond the main one. */
  secondarySponsors?: string[];
  /**
   * Explicit sponsorship flag, set on event Cards (workshop/webinar/podcast).
   * A deal attribute only: it never changes the Card's format, document
   * templates, or validation.
   */
  sponsored?: boolean;
  /** Operator's recorded decision to omit this event from Weekly Upcoming Events. */
  weeklyNewsletterExclusionReason?: string;
  /** Issue number for recurring publications, e.g. "298". */
  issueNumber?: string;
  references?: CardLink[];
  cardLinks?: CardLink[];
  /** Google Calendar invites linked to this Card (see CardCalendarInvite). */
  calendarInvites?: CardCalendarInvite[];
  /** Guest email addresses used for this Card's calendar invitation. */
  guestEmails?: string[];
  eventTime?: {
    startIso: string;
    endIso: string;
    timeZone: string;
    durationMinutes: number;
    eventKey: string;
    googleEventIds: Record<string, string>;
    sync: 'syncing' | 'synced' | 'deferred';
    syncStartedAt: string;
    reason?: string;
    /** This event's own Zoom meeting link (one meeting per event); absent for events still on the old shared room or without Zoom. */
    zoomUrl?: string;
    generation?: number;
    status?: 'proposed' | 'approved' | 'released';
    /**
     * The Card's own attendee-free public event entries (its `card:<id>` public DTC
     * events entry and silent personal copies), kept live and linked beside
     * the invitation once an event takes the Card's eventTime. A Card without
     * an invitation keeps those ids in `googleEventIds`.
     */
    listing?: { eventKey: string; googleEventIds: Record<string, string> };
  };
  tags?: string[];
  /**
   * The audience Q&A room of an event Card (podcast, webinar, workshop,
   * office-hours) on qna.dtcdev.click. `questions` is the permanent copy
   * saved when the room was closed by the "Close Q&A and save all audience
   * questions" step.
   */
  qna?: CardQna;
  /**
   * Display-only shared course room for a course stream Card (pre-course Q&A,
   * launch and office-hours streams): the parent course Card's room from
   * GET /api/cards/:id. Never persisted; the child's own legacy room stays
   * in `qna` storage untouched.
   */
  sharedQna?: CardQna;
  /** Parent course Card id behind `sharedQna`. */
  sharedQnaCourseCardId?: string;
  /**
   * Administrative owner of the Card. Optional: existing and system-created
   * Cards without an explicit owner are honestly unassigned and are never
   * backfilled from Task assignees or historical text. Outside the Task
   * aggregate: an authorized Task action retains it unchanged.
   */
  ownerId?: string;
  /** System-owned Task aggregate. Archived Tasks remain part of taskCount. */
  taskCount: number;
  /** Number of attached Tasks in todo or waiting state. */
  openTaskCount: number;
  stage: 'preparation' | 'announced' | 'after-event' | 'done';
  /**
   * `active` Cards sit on the board, `parked` Cards are set aside with open
   * work remaining (a second Archive category), and `archived` Cards are done
   * or manually paused. A manually archived Card keeps its open Tasks
   * restorable: the Tasks stay `todo`/`waiting` but hide from open queues
   * until unarchive. `manuallyArchived` marks that pause; its absence means
   * the ordinary done Archive.
   */
  status: 'active' | 'parked' | 'archived';
  completedAt?: string;
  completedBy?: string;
  activeStageBeforeCompletion?: 'preparation' | 'announced' | 'after-event';
  manuallyArchived?: boolean;
  artifactRefs?: ArtifactRef[];
  intakeRefs?: IntakeRef[];
  auditEventRefs?: AuditEventRef[];
  createdAt: string;
  updatedAt: string;
}

// --- Template ---

export interface Reference {
  name: string;
  url: string;
}

export interface CardLinkDefinition {
  name: string;
}

/** A Task on another Card that links this Card. */
export interface TaskCardBackReference {
  taskId: string;
  cardId: string;
}

/**
 * A number entered on the Card (e.g. "Number of workshops") that decides how
 * many times the Template's repeated Tasks (`TaskDefinition.repeat`) exist.
 */
export interface CountField {
  id: string;
  label: string;
  default: number;
  min: number;
  max: number;
}

/** Repeat a Task once per unit of a count field, numbered 1..N. */
export interface TaskRepeat {
  countField: string;
}

/** The kind of Card a Task may link (`Task.linkedCardId`). */
export interface TaskLinkCard {
  templateType: string;
  /**
   * Event slot name (e.g. "Pre-Course Live Q&A", "Workshop {n}"). A slot Task
   * gets its own undated Card of `templateType`, created and linked with the
   * Card that owns the Task; `{n}` is the repeat instance number.
   */
  slot?: string;
}

export interface ExternalSourceDocument {
  id: string;
  location: string;
  kind: 'external-process' | 'external-template' | 'external-assistant';
  status: 'provenance-only' | 'pending-copy' | 'verified-external';
  note: string;
}

export interface TaskClosure {
  successCriteria: string;
  followUp: 'none' | 'waiting' | 'handoff' | 'review';
  closeCondition: string;
  waitingFor?: string;
  followUpAfterDays?: number;
  recipientRole?: string;
}

export interface TaskDefinition {
  refId: string;
  description: string;
  offsetDays: number;
  /**
   * Which Card date `offsetDays` counts from: the cohort START (`anchorDate`,
   * the default) or the cohort END (`endDate`). Closeout work (certificates,
   * testimonials, payout, retrospective) anchors to END so it stays after
   * delivery no matter how long the cohort runs.
   */
  anchor?: 'start' | 'end';
  /**
   * Optional checklist group (e.g. "secondary"): tasks in a group are only
   * instantiated when the group is selected at Card creation. Ungrouped
   * tasks always instantiate.
   */
  optionalGroup?: string;
  /**
   * Repeat this Task per unit of a count field. Consecutive definitions with
   * the same count field form one group repeated together; `{n}` in the
   * description is the instance number (appended when absent).
   */
  repeat?: TaskRepeat;
  /** The kind of Card a Task from this definition links. */
  linkCard?: TaskLinkCard;
  /**
   * Runtime only, set by `expandTaskDefinitions`: the Task's place in the
   * Card's checklist. Absent on authored definitions.
   */
  order?: number;
  taskKind?: 'procedure' | 'communication' | 'milestone' | 'milestone-plus-publication'
    | 'handoff' | 'waiting-input' | 'validation' | 'approval-gate' | 'checklist' | 'dynamic-slot';
  ownerRole?: string;
  tools?: string[];
  instructionExemptReason?: string;
  runtimeInstructionSource?: string;
  closure?: TaskClosure;
  isMilestone?: boolean;
  stageOnComplete?: string;
  /** The podcast episode stage completing this Task marks (podcast/cardStatus.ts). */
  episodeStage?: EpisodeStage;
  assigneeId?: string;
  instructionsUrl?: string;
  instructionDocId?: string;
  instructionStepId?: string;
  phase?: string;
  requires?: string[];
  /** Whether this Task needs an interactive browser; absent is not classified. */
  browserRequirement?: BrowserRequirement;
  /** `refId`s of the definitions that must be done before this one. */
  dependsOn?: string[];
  validation?: string | Record<string, unknown>;
  requiredLinkName?: string;
  requiresFile?: boolean;
  /**
   * When true, the Task cannot be marked done until its Card links at least
   * one calendar invite. Webinar/podcast invite Tasks carry this; the
   * `create-calendar-invite` template ref implies it for Cards created
   * before their Template declared it.
   */
  requiresCalendarInvite?: boolean;
  proofRequirement?: ProofRequirement;
  /** Checklist tag split out of the description (e.g. "Podcast page"). */
  tags?: string[];
  artifactRefs?: ArtifactRef[];
  intakeRefs?: IntakeRef[];
  auditEventRefs?: AuditEventRef[];
}

/** Definition-owned Card defaults captured when a Template is applied. */
export interface TemplateCardDefinitionSnapshot {
  guestIntake?: import('./events/guestIntakePolicy').GuestIntakePolicy;
  eventPolicy?: EventPolicy;
  tags: string[];
  sourceDocIds: string[];
  references: Reference[];
  cardLinkDefinitions: CardLinkDefinition[];
  /**
   * Template task refs the Card has accounted for at its `templateVersion`:
   * instantiated as Tasks, or deliberately left out. A Template update adds
   * a Task only for a ref outside this set.
   */
  taskRefs: string[];
  /** The Template's episode stage Tasks by stage; absent when the Template marks none. */
  episodeStages?: EpisodeStageRefs;
}

/**
 * Definition-owned Task values captured when a Template is applied. Runtime
 * status, evidence, notes, links and history deliberately never live here.
 */
export interface TemplateTaskDefinitionSnapshot {
  description: string;
  date: string;
  templateOffsetDays: number;
  /**
   * Canonical schedule anchor captured when a Template is applied. Only END
   * is stored: an absent anchor and an explicit START anchor both mean the
   * cohort START date, so START-anchored Tasks keep the snapshot shape they
   * have always had.
   */
  templateAnchor?: 'end';
  templateTaskOrder: number;
  isMilestone?: boolean;
  stageOnComplete?: string;
  assigneeId?: string;
  instructionsUrl?: string;
  instructionDocId?: string;
  instructionStepId?: string;
  phase?: string;
  requires?: string[];
  /** Whether this Task needs an interactive browser; absent is not classified. */
  browserRequirement?: BrowserRequirement;
  /** Template refIds this Task depended on; the Task itself stores resolved ids in `dependsOn`. */
  dependsOnRefs?: string[];
  validation?: string | Record<string, unknown>;
  requiredLinkName?: string;
  requiresFile?: boolean;
  /**
   * When true, the Task cannot be marked done until its Card links at least
   * one calendar invite. Webinar/podcast invite Tasks carry this; the
   * `create-calendar-invite` template ref implies it for Cards created
   * before their Template declared it.
   */
  requiresCalendarInvite?: boolean;
  proofRequirement?: ProofRequirement;
  tags?: string[];
  sourceDocIds?: string[];
}

export interface Template {
  guestIntake?: import('./events/guestIntakePolicy').GuestIntakePolicy;
  eventPolicy?: EventPolicy;
  id: string;
  /** Authored identity and schema revision, separate from runtime id/version. */
  authoredId?: string;
  schemaVersion?: number;
  department?: string;
  businessSystem?: string;
  ownerRole?: string;
  status?: 'draft' | 'proposed' | 'active' | 'review-due' | 'blocked' | 'deprecated' | 'archived';
  criticality?: 'core' | 'supporting' | 'historical';
  outcome?: string;
  tools?: string[];
  reviewCycleDays?: number;
  lastReviewedAt?: string | null;
  nextReviewAt?: string | null;
  externalSourceDocuments?: ExternalSourceDocument[];
  name: string;
  type?: string;
  /** Curated icon name (`templates/templateIcons.ts`) shown wherever the template's cards appear. */
  icon?: string;
  /** Pattern for the title of a Card a planning record links (`cards/cardTitlePattern.ts`). */
  cardTitle?: string;
  tags?: string[];
  phases?: WorkflowPhase[];
  sourceDocIds?: string[];
  references?: Reference[];
  cardLinkDefinitions?: CardLinkDefinition[];
  /** Numbers entered on the Card that drive repeated Tasks. */
  countFields?: CountField[];
  triggerType?: string;
  triggerSchedule?: string;
  triggerLeadDays?: number;
  triggerEnabled?: boolean;
  taskDefinitions?: TaskDefinition[];
  /**
   * Private-repository path, SHA256 content hash, and Git blob SHA1 for this
   * runtime projection. `sourceRevision` is the content hash the knowledge
   * store records (`sha256sum <file>`); it is never the Git blob. `sourceBlobSha`
   * is the Git blob (`git hash-object <file>`, `git rev-parse HEAD:<path>`) so
   * Orin can verify sync against Git without a Developer.
   */
  sourcePath?: string;
  sourceRevision?: string;
  sourceBlobSha?: string;
  /**
   * How the effective definition arrived: Git-seeded (`git`) or created
   * through the Templates API (`custom`). Pre-feature rows lack it until
   * the seed or a template write backfills it.
   */
  origin?: 'git' | 'custom';
  /**
   * True when an operator pinned a whole effective definition over the Git
   * base. The top-level fields always hold the effective definition, so
   * every reader sees a validated whole; `base` preserves the Git
   * projection underneath for reset and drift comparison.
   */
  pinned?: boolean;
  /** Per-lifetime identity token: a stale pair can never authorize a new row. */
  revision?: string;
  /** The Git projection underneath an operator pin (`origin === 'git'`). */
  base?: Record<string, unknown>;
  /** `base.sourceRevision` convenience for pin-drift comparison. */
  baseSourceRevision?: string | null;
  /** `base.sourceBlobSha` convenience for pin-drift comparison. */
  baseSourceBlobSha?: string | null;
  /** Required monotonic optimistic-concurrency token. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

// --- Recurring ---

/** What one firing of a recurring schedule did: work or no work, success or not. */
export type RecurringRunOutcome = 'succeeded' | 'failed';

export interface RecurringConfig {
  id: string;
  description: string;
  cronExpression: string;
  assigneeId?: string;
  instructionsUrl?: string;
  instructionDocId?: string;
  instructionStepId?: string;
  requires?: string[];
  /** Whether this Task needs an interactive browser; absent is not classified. */
  browserRequirement?: BrowserRequirement;
  proofRequirement?: ProofRequirement;
  requiredLinkName?: string;
  requiresFile?: boolean;
  tags?: string[];
  enabled: boolean;
  /** First civil date the schedule matches, recomputed whenever it is written. */
  nextRunDate?: string;
  lastRunAt?: string;
  lastRunOutcome?: RecurringRunOutcome;
  /** Set when a schedule with generated history is deleted; the row stays as its tombstone. */
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** One config's one firing, kept so a schedule with history cannot be deleted. */
export interface RecurringRun {
  configId: string;
  date: string;
  outcome: RecurringRunOutcome;
  generatedTaskIds: string[];
  createdAt: string;
}

// --- User ---

export interface User {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  /** Authorization role. `admin` may manage users; `operator` is read-only for user data. */
  role?: UserRole;
  /** When true the account is disabled and cannot log in. */
  disabled?: boolean;
  /**
   * Google profile photo URL from the last SSO sign-in (absent until the person
   * signs in). The URL is unguessable but public; the bytes are never stored.
   */
  picture?: string;
  /** The person's own UI preferences (allowlisted keys, routes/mePreferences.ts). */
  preferences?: Record<string, unknown>;
}

export type UserRole = 'admin' | 'operator';

/** What a deleted account leaves behind: a name for the history that cites it. */
export interface FormerUser {
  id: string;
  name: string;
  deletedAt: string;
}

// --- Session ---

export interface Session {
  userId: string;
  createdAt: string;
  expiresAt: string;
  /** DynamoDB TTL epoch seconds. */
  ttl?: number;
}

// --- Admin-issued scoped CLI API tokens ---

/** A revocable, hashed bearer credential for a non-browser agent. */
export interface ApiToken {
  id: string;
  /** SHA-256 of the presented token; the raw token is stored only by the CLI. */
  tokenHash: string;
  userId: string;
  issuedBy: string;
  label: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  ttl: number;
}

/** Safe metadata returned by the management API and `dataops whoami`. */
export interface ApiTokenSummary {
  id: string;
  userId: string;
  issuedBy: string;
  label: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  ttl?: number;
}

// --- Lambda ---

export interface LambdaEvent {
  httpMethod: string;
  path: string;
  headers?: Record<string, string> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  queryStringParameters?: Record<string, string> | null;
}

export interface LambdaResponse {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
  /** Set when `body` is base64-encoded binary (images, gzip, downloads). */
  isBase64Encoded?: boolean;
}
