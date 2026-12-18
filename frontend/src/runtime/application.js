import {
  addDaysIso, canonicalWorkspaceUrl,
  cardAnchorTone, cardsHeaderViewModel, compareIsoDate, dedupeWorkTasks,
  formatCardAnchorLabel,
  formatTaskDateMeta, groupCardItemsByMonth, groupCardItemsByStage,
  hasApprovedArtifactEvidence, hasTaskFileEvidence, isActiveWorkCard,
  isArchivedWorkCard, isFollowUpDueTask, isOpenWorkTask,
  isParkedWorkCard,
  isTaskDueToday, isTaskOverdue, isWaitingOrFollowUpTask,
  parseWorkspaceLocation, summarizeCardProgress, taskDate, taskProofState,
  taskRequiresApprovedArtifact, tasksFromWorkPayload, tasksSectionTitle,
  todayIsoDate, workCardIssueNumber, workCardSubtitle, workCardTitle, workTaskTitle, workflowTaskGroups,
  workspacePath, workspaceRouteFor,
} from "../core/workspace.js";
import {
  cardsFromWorkPayload,
  compareQualityFindings, currentOperatorIdFromPayload,
  dedupeQualityFindings,
  emptyOperationsDocsSnapshot,
  emptyOperationsQualitySnapshot, emptyOperationsRecurringSnapshot,
  emptyOperationsWorkSnapshot,
  findingMatchesCard,
  labelizeWorkValue, normalizeOperationsQualitySnapshot,
  normalizeQualityFinding, normalizeTemplateMatchValue,
  recurringConfigsFromPayload, settledPayload, taskHasClearProofInstruction,
  taskNeedsProofInstruction, usersFromWorkPayload,
} from "../core/operations-model.js";
import { createWorkModel } from "../core/work-model.js";
import { bindBookkeepingData, createFinanceSurface, forgetBookkeepingData } from "../surfaces/finance/index.js";
import { createAdminSurface } from "../surfaces/operations/index.js";
import { createPlanningSurface } from "../surfaces/planning.js";
import { createTasksSurface } from "../surfaces/tasks/index.js";
import { createWorkDetailSurface } from "../surfaces/work-detail/index.js";
import { createKnowledgeSurface } from "../surfaces/knowledge/index.js";
import { createDocumentEditor } from "../surfaces/document-editor/index.js";
import { createPodcastSurface } from "../surfaces/podcast/index.js";
import { createMetricsSurface } from "../surfaces/metrics/metrics-surface.js";
import { createPlansSurface } from "../surfaces/plans/plans-surface.js";
import { createPromotionSurface } from "../surfaces/promotion.js";
import { createEmailQueueSurface } from "../surfaces/email-queue.js";
import { createSalesCampaignsSurface } from "../surfaces/sales-campaigns.js";
import { createCampaignsSurface } from "../surfaces/campaigns.js";
import { createInboxSurface } from "../surfaces/inbox.js";
import { createDocumentsSurface } from "../surfaces/documents.js";
import { createOperatingModelSurface } from "../surfaces/operating-model.js";
import { createAccessShell } from "../shell/access.js";
import { createApiClient, resolveApiBase } from "../shell/api.js";
import { createFeedbackShell } from "../shell/feedback.js";
import { bindInAppLinks } from "../shell/link-navigation.js";
import { createNavigationShell } from "../shell/navigation.js";
import { createStartupOrchestration } from "../shell/startup-orchestration.js";
import { cardLinkTarget } from "../core/links.js";
import { initializeAppShell } from "../shell/bootstrap.js";
import { queryAppDom } from "../shell/dom-bindings.js";
import { bindApplicationEvents } from "./application-events.js";
import { createOperationKernel } from "./operation-kernel.js";
import { createApplicationShells } from "./shell-composition.js";
import { createBackgroundRender } from "./background-render.js";
import { createWorkspaceState } from "../runtime/workspace-state.js";
import { createSurfaceBridge, createSurfaceComposition } from "./surface-composition.js";
let knowledgeSurface;
let documentEditorSurface;
let podcastSurface;
let plansSurface;
let metricsSurface;
let promotionSurface;
let emailQueueSurface;
let salesCampaignsSurface;
let campaignsSurface;
let inboxSurface;
let documentsSurface;
let operatingModelSurface;
let navigationShell;
let accessShell;

const surfaceBridge = createSurfaceBridge();
const {
  applyWorkspaceRoute, beginDocumentNavigation, canLeaveDocumentEditor, clearDocumentFilters,
  closeDiff, closeLightbox, closeQuickNav, createDocument, deleteCurrentDoc, discardAllDrafts, discardDraft, docPathFromLocation,
  emptyNote, enterRenderedMode, escapeRegex, folderExists, folderPathFromLocation, getActiveWorkspaceRoute,
  getActiveWorkspaceRouteToken, getPendingLegacyRoute, getWorkspaceEntityState, humanizeOptionLabel,
  isWorkspaceRouteFresh, labelForPath, listDraftPaths, loadDocuments, localDocPathFromHref, navigateCanonicalWorkspace,
  onFilterChange, openHistory, openDocMenu, openDocument, openQuickNav, populateFilterOptions,
  refreshChangesPanel, refreshDocuments, refreshKnowledgeStatus, renameCurrentDoc, renderDocsSurface, renderProcessesSurface,
  renderUnifiedSearchSurface, resolveDocReference, resolveMarkdownDocLink, restoreDocumentFilters, saveAllDrafts,
  saveCurrentDocument, setFolderUrl, setSaveState, setWorkspaceEntityState, showCreate, showLibrary,
  storeDraft, syncLibraryRouteTitle, syncTitleToMarkdown, updateQuickNavMatches, updateSaveState,
  titleFromMarkdown, toggleViewMode, updateFilterSummary,
  updateViewToggleAvailability, visibleDocUrl, closeHistory, resizeDocumentTitle,
} = surfaceBridge;
const API_BASE = resolveApiBase({ documentRef: document, windowRef: window });
const { apiUrl, request } = createApiClient({
  apiBase: API_BASE,
  fetchImpl: (...args) => fetch(...args),
  storage: localStorage,
});
const workspaceState = createWorkspaceState({
  emptyOperationsDocsSnapshot,
  emptyOperationsQualitySnapshot,
  emptyOperationsRecurringSnapshot,
  emptyOperationsWorkSnapshot,
  getAccountIdentityState: () => getAccountIdentityState(),
  getWorkspaceEntityState,
  setWorkspaceEntityState,
});
const {
  documentState,
  knowledgeState,
  qualityFiltersState,
  tasksSurfaceState,
  workDetailState,
  workModelState,
} = workspaceState;

const dom = queryAppDom(document);
const {
  body, sidebar, sidebarScrim, mobileMenuButton,
  sidebarCloseButton, sidebarCollapseButton, themeToggleButton,
  changesSection, changesCount, changesStatus,
  changesList, changesSaveAll, changesDiscardAll,
  knowledgeSection, knowledgeStatusText, historyButton, knowledgeStatusButton, historyModal, historyClose,
  historyPath, historySearchForm, historyStatus, historyVersions, historyComparison,
  searchForm, searchInput,
  domainFilter, typeFilter, systemFilter, tagFilter,
  filtersSection, filterCount, helpModal, helpClose,
  documentList, pageShell, documentRowTemplate,
  mobileTitle,
  editorInlineStatus, editorSaveState, editorDiscardButton,
  editorSaveButton, documentTitle, documentPath,
  editor, editorView, renderedView, viewToggleButton, docMenuButton,
  newDocForm, newDocPath,
  newDocTitle, newDocType, newDocSummary, workspaceNavButtons,
  tasksNavSectionButtons, docContextReturn,
  docState,
  taskPanel, taskPanelTitle, taskPanelBody, taskPanelClose, taskModalBackdrop,
  cardPanel, cardPanelTitle, cardPanelBody, cardPanelClose,
  cardModalBackdrop, diffModal, diffTitle, diffBody, diffClose, lightbox,
  lightboxImg, lightboxCaption, quickNav, quickNavInput, quickNavResults,
} = dom;
// Every repaint caused by data the operator did not ask for goes through here.
const backgroundRender = createBackgroundRender({
  documentRef: document,
  root: documentList,
  render: () => refreshDocuments(),
});
const renderInBackground = (change) => backgroundRender.request(change);
const {
  allWorkTasks,
  basename,
  canLeaveCurrentDocument,
  cleanPath,
  debounce,
  escapeHtml,
  isOperationsWorkspaceVisible,
  legacyViewToTasksSection,
  refreshOperationsRecurringSnapshot,
  renderOperationsWorkspace,
  setRouteTitle,
  setView,
  showsSharedSnapshots,
  showWorkspaceSurface,
  syncWorkspaceNav,
  workApiUrl,
} = createSurfaceComposition({
  apiUrl,
  renderInBackground,
  settleBackgroundRender: () => backgroundRender.settled(),
  body,
  clearTimeoutImpl: clearTimeout,
  dedupeWorkTasks,
  emptyOperationsRecurringSnapshot,
  getCanLeaveDocumentEditor: () => canLeaveDocumentEditor,
  getCanLeaveFinanceSurface: () => canLeaveFinanceSurface,
  getKnowledgeSelectedFolder: () => knowledgeState.selectedFolder,
  getNormalizeOperationsRecurringSnapshot: () =>
    normalizeOperationsRecurringSnapshot,
  getRenderAdminSurfaceView: () => renderAdminSurfaceView,
  getRenderBookkeepingSurface: () => renderBookkeepingSurface,
  getRenderFinanceOverviewSurface: () => renderFinanceOverviewSurface,
  getRenderInventorySurface: () => renderInventorySurface,
  getRenderCalendarSurface: () => renderCalendarSurface,
  getRenderDocsSurface: () => renderDocsSurface,
  getRenderInboxSurface: () => inboxSurface?.renderInbox || (() => undefined),
  getRenderDocumentsSurface: () => documentsSurface?.renderDocumentsSurface || (() => undefined),
  getRenderPlansSurface: () => plansSurface?.renderPlansSurface || (() => undefined),
  getRenderMetricsSurface: () => metricsSurface?.renderMetricsSurface || (() => undefined),
  getRenderCampaignsSurface: () => campaignsSurface?.renderCampaignsSurface || (() => undefined),
  getRenderEmailQueueSurface: () => emailQueueSurface?.renderEmailQueueSurface || (() => undefined),
  getRenderSalesCampaignsSurface: () => salesCampaignsSurface?.renderSalesCampaignsSurface || (() => undefined),
  getRenderContentQueueSurface: () => promotionSurface?.renderPromotionSurface || (() => undefined),
  getRenderNewsletterSurface: () => renderNewsletterSurface,
  getRenderOperatingModel: () => operatingModelSurface?.renderOperatingModel || (() => undefined),
  getRenderPodcastSurface: () =>
    podcastSurface?.renderPodcastSurface || (() => undefined),
  getRenderSponsorCrmSurface: () => renderSponsorCrmSurface,
  getRenderTasksSurface: () => renderTasksSurface,
  getRenderUsersSurfaceView: () => renderUsersSurfaceView,
  getSearchValue: () => searchInput.value,
  isOpenWorkTask,
  mobileTitle,
  navigateCanonicalWorkspace,
  recurringConfigsFromPayload,
  refreshDocuments,
  renderClosedView: (view) => accessShell.renderClosedView(view),
  request,
  searchInput,
  setTimeoutImpl: setTimeout,
  tasksFromWorkPayload,
  tasksNavSectionButtons,
  windowConsole: console,
  workspacePath,
  workspaceNavButtons,
  workspaceState,
});
const {
  confirmDialog,
  renderEntityLoadState,
  renderEntityLoadingState,
  showUndoToast,
} = createFeedbackShell({
  clearTimeoutImpl: clearTimeout,
  documentRef: document,
  HTMLElementClass: HTMLElement,
  labelizeWorkValue,
  requestAnimationFrameImpl: requestAnimationFrame,
  setTimeoutImpl: setTimeout,
});
const {
  canLeaveFinanceSurface,
  renderBookkeepingSurface,
  renderFinanceOverviewSurface,
  renderInventorySurface,
  renderSponsorCrmSurface,
} = createFinanceSurface({
  documentList,
  escapeHtml,
  formatTaskDateMeta,
  getPendingLegacyRoute,
  humanizeOptionLabel,
  isWorkspaceRouteFresh,
  navigateCanonicalWorkspace,
  openTaskPanel: (...args) => openTaskPanel(...args),
  request,
  renderEntityLoadState,
  setRouteTitle, todayIsoDate,
  viewportWidth: () => window.innerWidth,
  workApiUrl,
});
const { renderCalendarSurface, renderNewsletterSurface } =
  createPlanningSurface({
    documentList,
    escapeHtml,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    todayIsoDate,
    viewportWidth: () => window.innerWidth,
    workApiUrl,
  });
operatingModelSurface = createOperatingModelSurface({
  apiUrl,
  documentList,
  getActiveWorkspaceRoute,
  navigateCanonicalWorkspace,
  openDocument: (...args) => openDocument(...args),
  openHistory: (...args) => openHistory(...args),
  request,
  resolveDocReference: (...args) => resolveDocReference(...args),
  setRouteTitle,
});
const {
  account: {
    activeWorkOwner, activeWorkOwnerId, closeSettingsMenu,
    currentOperatorFromPayload, ensureAccountIdentity, getAccountIdentityState,
    isSettingsMenuOpen, readLocalPreviewContext, refreshAccountIdentity,
  },
  preferences: {
    closeSidebar,
  },
} = createApplicationShells({
  canLeaveCurrentDocument,
  documentRef: document,
  dom,
  fetchImpl: (...args) => fetch(...args),
  HTMLElementClass: HTMLElement,
  isOperationsWorkspaceVisible,
  onActorKnown: (actor) => { accessShell.learn(actor.role); bindBookkeepingData(actor.id); },
  onSignOut: () => { accessShell.forget(); forgetBookkeepingData(); },
  refreshDocuments,
  showWorkspaceSurface,
  windowRef: window,
});
// Admin-only areas: the state shown in place of a closed destination.
accessShell = createAccessShell({
  documentList, documentRef: document, getActiveWorkspaceRoute, isOperationsWorkspaceVisible,
  navigateCanonicalWorkspace, readLocalPreviewContext, request, setRouteTitle, storage: localStorage,
  usersFromWorkPayload, workApiUrl,
  // The Email queue is admin-only: its count is asked once the account turns out to be an admin.
  onAdminAccess: () => emailQueueSurface?.refreshEmailQueueBadge(),
  // The Tasks views name the account through the work model; any other route asks once.
  onRefreshed: () => getActiveWorkspaceRoute()?.view !== "tasks" && ensureAccountIdentity({ request, usersFromWorkPayload, workApiUrl }),
});

const {
  buildOperationsReferenceLinks,
  currentOperatorIdForTodayScope,
  dedupeOperationItems,
  isAtRiskWorkflowSlug,
  isFollowUpDoc,
  isRecurringWorkflowSlug,
  isSyntheticCurrentOperatorId,
  isTaskAssignedTo,
  isWorkflowTemplateDoc,
  normalizeCardTaskMap,
  normalizeOperationsRecurringSnapshot,
  normalizeOperationsWorkSnapshot,
  operationItemFromCard,
  operationItemFromDoc,
  operationItemFromTask,
  operationItemFromTemplate,
  countLabel,
  openQualityFinding,
  operationsViewTitle,
  referenceCountLabel,
  renderDocsAvailabilityState,
  renderHonestState,
  renderOperationsLane,
  renderOperationsReference,
  renderOperationsRuntimeState,
  renderQualityFindingRow,
  renderSurfaceHeader,
  surfaceDescription,
  sortActiveWorkCards,
  sortWorkTasks,
  summarizeWorkflowTemplate,
  taskNextActionLabel,
  taskSortDate,
  taskSourceLabel,
  workflowPriority,
  workflowSlugFromDoc,
} = createOperationKernel({
  basename,
  cleanPath,
  documentRef: document,
  getRecurringConfigTitle: (...args) => recurringConfigTitle(...args),
  openCardPanel: (...args) => openCardPanel(...args),
  openDocument: (...args) => openDocument(...args),
  openHistory: (...args) => openHistory(...args),
  openTaskPanel: (...args) => openTaskPanel(...args),
  resolveAssigneeLabel: (...args) => resolveAssigneeLabel(...args),
  resolveDocReference: (...args) => resolveDocReference(...args),
  showWorkspaceSurface: (...args) => showWorkspaceSurface(...args),
  tasksSectionTitle,
  workspaceState,
});
const {
  buildOperationsWorkModel,
  buildProcessQualityModel,
  buildTaskProcessQualityFindings,
  applyTaskToWorkSnapshot,
  refreshOperationsQualitySnapshot,
  refreshOperationsWorkSnapshot,
} = createWorkModel({
  renderInBackground,
  showsSharedSnapshots,
  activeWorkOwner,
  activeWorkOwnerId,
  allWorkTasks,
  apiUrl,
  buildOperationsReferenceLinks,
  compareQualityFindings,
  currentOperatorIdForTodayScope,
  currentOperatorIdFromPayload,
  dedupeQualityFindings,
  emptyOperationsQualitySnapshot,
  emptyOperationsWorkSnapshot,
  findingMatchesCard,
  isOperationsWorkspaceVisible,
  isWorkflowTemplateDoc,
  normalizeOperationsQualitySnapshot,
  normalizeOperationsRecurringSnapshot,
  normalizeOperationsWorkSnapshot,
  normalizeQualityFinding,
  normalizeTemplateMatchValue,
  operationItemFromCard,
  operationItemFromTask,
  operationItemFromTemplate,
  readLocalPreviewContext,
  refreshAccountIdentity,
  refreshDocuments,
  request,
  resolveDocReference,
  settledPayload,
  state: workModelState,
  summarizeWorkflowTemplate,
  taskHasClearProofInstruction,
  taskNeedsProofInstruction,
  tasksFromWorkPayload,
  usersFromWorkPayload,
  workApiUrl,
  workflowPriority,
});
const startupOrchestration = createStartupOrchestration({
  refreshOperationsWorkSnapshot,
  refreshOperationsRecurringSnapshot,
  refreshOperationsQualitySnapshot,
});
const {
  refreshUsersSurface,
  renderAdminSurface,
  renderAdminSurfaceView,
  renderUsersSurfaceView,
} = createAdminSurface({
  apiUrl,
  currentOperatorIdFromPayload,
  documentList,
  getActiveWorkspaceView: () => workspaceState.activeWorkspaceView,
  getActiveWorkspaceRouteToken,
  isWorkspaceRouteFresh,
  readLocalPreviewContext,
  refreshAccountIdentity,
  refreshDocuments,
  renderHonestState,
  renderInBackground,
  renderSurfaceHeader,
  request,
  setRouteTitle,
  settledPayload,
  surfaceDescription,
  usersFromWorkPayload,
  workApiUrl,
});
const {
  closeCardPanel,
  closeTaskPanel,
  getTaskRouteContext,
  handleWorkspaceEntityModalKeydown,
  hydrateCardPanel,
  hydrateTaskPanel,
  openCardPanel,
  openTaskPanel,
  prepareCardPanel,
  prepareTaskPanel,
  renderArtifactList,
  resetCardPanel,
  resetTaskPanel,
  resolveAssigneeLabel,
  resolveCardLabel,
  resolveTaskQueueRouteContext,
  setTaskRouteContextFromRoute,
} = createWorkDetailSurface({
  addDaysIso,
  body,
  buildTaskProcessQualityFindings,
  cardPanel,
  cardPanelBody,
  cardPanelClose,
  cardPanelTitle,
  cardAnchorTone,
  escapeHtml,
  fetchResource: (url, options) => fetch(url, options),
  FOCUSABLE_SELECTOR:
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  formatCardAnchorLabel,
  formatTaskDateMeta,
  getActiveTasksSection: () => workspaceState.activeTasksSection,
  getActiveWorkspaceRoute,
  getActiveWorkspaceRouteToken,
  getActiveWorkspaceView: () => workspaceState.activeWorkspaceView,
  getAllDocuments: () => knowledgeState.allDocuments,
  getCurrentOperator: () => getAccountIdentityState().user,
  hasApprovedArtifactEvidence,
  hasTaskFileEvidence,
  isArchivedWorkCard,
  isParkedWorkCard,
  isWorkspaceRouteFresh,
  labelizeWorkValue,
  localDocPathFromHref,
  navigateCanonicalWorkspace,
  openDocument,
  openQualityFinding,
  parseWorkspaceLocation,
  promptUser: (message, initialValue) => window.prompt(message, initialValue),
  refreshDocuments,
  applyTaskToWorkSnapshot,
  refreshOperationsWorkSnapshot,
  renderEntityLoadState,
  renderTasksSurface: (documents, section) =>
    renderTasksSurface(documents, section),
  request,
  resolveDocReference,
  scheduleAnimationFrame: (callback) => requestAnimationFrame(callback),
  settledPayload,
  showUndoToast,
  state: workDetailState,
  summarizeCardProgress,
  taskDate,
  taskPanel,
  taskPanelBody,
  taskPanelClose,
  taskPanelTitle,
  taskProofState,
  taskRequiresApprovedArtifact,
  tasksFromWorkPayload,
  todayIsoDate,
  workApiUrl,
  workCardIssueNumber,
  workCardSubtitle,
  workCardTitle,
  workTaskTitle,
  workflowTaskGroups,
});
// A plain click on a link to a Card opens it as a dialog over this page.
document.addEventListener("click", (event) => {
  const cardId = cardLinkTarget(event, window.location.origin);
  if (!cardId) return;
  event.preventDefault();
  openCardPanel(cardId);
});
const {
  openQuickTaskForm,
  openQuickWorkflowForm,
  recurringConfigTitle,
  refreshRuntimeTemplates,
  renderTasksSurface,
  resolveTemplateRouteEntity,
  setRuntimeTemplateRoute,
} = createTasksSurface({
  addBeforeUnloadListener: (listener) =>
    window.addEventListener("beforeunload", listener),
  allWorkTasks,
  buildOperationsWorkModel,
  cardsHeaderViewModel,
  compareIsoDate,
  confirmDialog,
  countLabel,
  debounce,
  documentList,
  escapeHtml,
  formatTaskDateMeta,
  getActiveTasksSection: () => workspaceState.activeTasksSection,
  getActiveWorkspaceRoute,
  getActiveWorkspaceRouteToken,
  getAllDocuments: () => knowledgeState.allDocuments,
  getCurrentOperator: () => getAccountIdentityState().user,
  getPendingLegacyRoute,
  getTaskRouteContext,
  getWorkspaceEntityState,
  groupCardItemsByMonth,
  groupCardItemsByStage,
  isArchivedWorkCard,
  isParkedWorkCard,
  localDocPathFromHref,
  isFollowUpDueTask,
  isOpenWorkTask,
  isOperationsWorkspaceVisible,
  isTaskDueToday,
  isTaskOverdue,
  isWaitingOrFollowUpTask,
  isWorkspaceRouteFresh,
  listDraftPaths,
  navigateCanonicalWorkspace,
  openDocument,
  openCardPanel,
  openTaskPanel,
  operationItemFromCard,
  referenceCountLabel,
  refreshDocuments,
  refreshOperationsRecurringSnapshot,
  refreshOperationsWorkSnapshot,
  renderEntityLoadState,
  renderHonestState,
  renderOperationsRuntimeState,
  renderSurfaceHeader,
  resolveAssigneeLabel,
  resolveDocReference,
  request,
  scheduleAnimationFrame: (callback) => requestAnimationFrame(callback),
  setRouteTitle,
  setWorkspaceEntityState,
  shellBody: body,
  showUndoToast,
  sortWorkTasks,
  state: tasksSurfaceState,
  surfaceDescription,
  summarizeCardProgress,
  taskDate,
  taskNextActionLabel,
  taskProofState,
  taskSourceLabel,
  tasksSectionTitle,
  tasksFromWorkPayload,
  todayIsoDate,
  workApiUrl,
  workCardIssueNumber,
  workCardSubtitle,
  workCardTitle,
  workTaskTitle,
});



podcastSurface = createPodcastSurface({
  apiUrl,
  documentList,
  getActiveWorkspaceRoute,
  getActiveWorkspaceView: () => workspaceState.activeWorkspaceView,
  navigateCanonicalWorkspace,
  request,
  setRouteTitle,
});

const plansMetricsSurfaceContext = {
  documentList,
  getActiveWorkspaceRoute,
  navigateCanonicalWorkspace,
  request,
  setRouteTitle,
  todayIsoDate,
  workApiUrl,
};
plansSurface = createPlansSurface(plansMetricsSurfaceContext);
metricsSurface = createMetricsSurface(plansMetricsSurfaceContext);
campaignsSurface = createCampaignsSurface(plansMetricsSurfaceContext);

emailQueueSurface = createEmailQueueSurface({ documentList, getActiveWorkspaceRoute, navigateCanonicalWorkspace, request, setRouteTitle, workApiUrl });
salesCampaignsSurface = createSalesCampaignsSurface(plansMetricsSurfaceContext);

promotionSurface = createPromotionSurface({
  documentList,
  getActiveWorkspaceRoute,
  navigateCanonicalWorkspace,
  request,
  setRouteTitle,
  workApiUrl,
});

inboxSurface = createInboxSurface({
  apiUrl,
  documentList,
  getActiveWorkspaceRoute,
  navigateCanonicalWorkspace,
  request,
  setRouteTitle,
  workApiUrl,
});

documentsSurface = createDocumentsSurface({
  documentList,
  getActiveWorkspaceRoute,
  navigateCanonicalWorkspace,
  request,
  setRouteTitle,
  workApiUrl,
});

knowledgeSurface = createKnowledgeSurface({
  knowledgeTools: document.querySelector("#knowledge-tools"),
  renderInBackground,
  showsSharedSnapshots,
  apiUrl,
  basename,
  beginDocumentNavigation,
  buildOperationsWorkModel,
  buildOperationsReferenceLinks,
  buildProcessQualityModel,
  cardsFromWorkPayload,
  canLeaveCurrentDocument,
  cleanPath,
  closeSidebar,
  confirmDialog,
  diffBody,
  diffClose,
  diffModal,
  diffTitle,
  docContextReturn,
  docMenuButton,
  docState,
  documentList,
  documentPath,
  documentRowTemplate,
  documentState,
  documentTitle,
  draftKey: (...args) => documentEditorSurface.draftKey(...args),
  domainFilter,
  editor,
  editorView,
  emptyNote: (...args) => emptyNote(...args),
  enterRenderedMode: (...args) => enterRenderedMode(...args),
  escapeRegex,
  filterCount,
  knowledgeState,
  getActiveWorkspaceRoute,
  getActiveTasksSection: () => workspaceState.activeTasksSection,
  getActiveWorkspaceView: () => workspaceState.activeWorkspaceView,
  getDocsAvailability: () => workspaceState.docsSnapshot,
  getOperationsQualitySnapshot: () => workspaceState.qualitySnapshot,
  getOperationsRecurringSnapshot: () => workspaceState.recurringSnapshot,
  getOperationsWorkSnapshot: () => workspaceState.workSnapshot,
  labelizeWorkValue,
  listDraftPaths: (...args) => listDraftPaths(...args),
  navigateCanonicalWorkspace,
  openCardPanel,
  openHistory: (...args) => documentEditorSurface.openHistory(...args),
  openQuickWorkflowForm,
  openTaskPanel,
  qualityFiltersState,
  operationsViewTitle,
  quickNav,
  quickNavInput,
  quickNavResults,
  renderedView,
  refreshChangesPanel: (...args) => refreshChangesPanel(...args),
  refreshKnowledgeStatus: (...args) => refreshKnowledgeStatus(...args),
  refreshOperationsQualitySnapshot: (...args) =>
    startupOrchestration.refreshOperationsQualitySnapshot(...args),
  refreshOperationsRecurringSnapshot: (...args) =>
    startupOrchestration.refreshOperationsRecurringSnapshot(...args),
  refreshOperationsWorkSnapshot: (...args) =>
    startupOrchestration.refreshOperationsWorkSnapshot(...args),
  dispatchBootstrapSnapshots: (...args) =>
    startupOrchestration.dispatchBootstrapSnapshots(...args),
  renameCurrentDoc: (...args) => renameCurrentDoc(...args),
  deleteCurrentDoc: (...args) => deleteCurrentDoc(...args),
  renderDocsAvailabilityState,
  renderHonestState,
  renderOperationsReference,
  renderOperationsWorkspace,
  renderQualityFindingRow,
  renderSurfaceHeader,
  request,
  resetCardPanel,
  resetTaskPanel,
  resizeDocumentTitle: (...args) => resizeDocumentTitle(...args),
  searchInput,
  setDocsAvailability: (snapshot) => { workspaceState.docsSnapshot = snapshot; },
  setRouteTitle,
  setSaveState: (...args) => setSaveState(...args),
  setView,
  showCreate,
  showWorkspaceSurface,
  surfaceDescription,
  systemFilter,
  tagFilter,
  tasksFromWorkPayload,
  titleFromMarkdown: (...args) => titleFromMarkdown(...args),
  typeFilter,
  updateSaveState: (...args) => updateSaveState(...args),
  updateViewToggleAvailability: (...args) =>
    updateViewToggleAvailability(...args),
  workApiUrl,
  scheduleAnimationFrame: (callback) => requestAnimationFrame(callback),
  locationAdapter: window.location,
  historyAdapter: history,
  promptUser: (message, initialValue) => window.prompt(message, initialValue),
  storage: localStorage,
  viewportWidth: () => window.innerWidth,
  body,
});
surfaceBridge.setKnowledgeSurface(knowledgeSurface);

documentEditorSurface = createDocumentEditor({
  beginDocumentNavigation,
  apiUrl,
  basename,
  body,
  canLeaveCurrentDocument,
  changesCount,
  changesDiscardAll,
  changesList,
  changesSaveAll,
  changesSection,
  changesStatus,
  cleanPath,
  closeSidebar,
  confirmDialog,
  diffBody,
  diffModal,
  diffTitle,
  docMenuButton,
  documentPath,
  documentState,
  documentTitle,
  editor,
  editorDiscardButton,
  editorInlineStatus,
  editorSaveButton,
  editorSaveState,
  editorView,
  escapeHtml,
  historyPath, historySearchForm, historyStatus, historyVersions, historyComparison,
  historyButton,
  historyClose,
  historyModal,
  knowledgeStatusButton,
  knowledgeSection,
  knowledgeStatusText,
  getActiveWorkspaceRouteToken,
  isWorkspaceRouteFresh,
  knowledgeState,
  labelForPath: (...args) => labelForPath(...args),
  lightbox,
  lightboxCaption,
  lightboxImg,
  loadDocuments: (...args) => loadDocuments(...args),
  newDocPath,
  newDocForm,
  newDocSummary,
  newDocTitle,
  newDocType,
  openDocument: (...args) => openDocument(...args),
  openHistory: (...args) => openHistory(...args),
  operationsViewTitle,
  fetchBacklinksForCurrentDoc: (...args) =>
    knowledgeSurface.fetchBacklinksForCurrentDoc(...args),
  refreshDocuments: (...args) => refreshDocuments(...args),
  renderLoomBlock: (...args) => knowledgeSurface.renderLoomBlock(...args),
  renderRelatedDocsBlock: (...args) =>
    knowledgeSurface.renderRelatedDocsBlock(...args),
  renderWarningsBlock: (...args) =>
    knowledgeSurface.renderWarningsBlock(...args),
  renderedView,
  request,
  resetCardPanel,
  resetTaskPanel,
  resolveDocReference: (...args) => resolveDocReference(...args),
  resolveMarkdownDocLink: (...args) => resolveMarkdownDocLink(...args),
  searchInput,
  setFolderUrl: (...args) => setFolderUrl(...args),
  setRouteTitle,
  setView,
  showLibrary: (...args) => showLibrary(...args),
  showUndoToast,
  viewToggleButton,
  visibleDocUrl: (...args) => visibleDocUrl(...args),
  scheduleAnimationFrame: (callback) => requestAnimationFrame(callback),
  storage: localStorage,
  promptUser: (message, initialValue) => window.prompt(message, initialValue),
});
surfaceBridge.setDocumentEditorSurface(documentEditorSurface);

navigationShell = createNavigationShell({
  canLeaveCurrentDocument,
  canonicalWorkspaceUrl,
  clearDocumentFilters,
  closeSettingsMenu,
  closeSidebar,
  docPathFromLocation,
  documentList,
  documentRef: document,
  ensureSharedSnapshots: (...args) =>
    startupOrchestration.ensureSharedSnapshots(...args),
  folderExists,
  folderPathFromLocation,
  getDocsAvailability: () => workspaceState.docsSnapshot,
  getKnowledgeState: () => knowledgeState,
  getTasksSectionForLegacyView: legacyViewToTasksSection,
  historyRef: history,
  HTMLElementClass: HTMLElement,
  hydrateCardPanel,
  hydrateTaskPanel,
  locationRef: window.location,
  openDocument,
  operationsViewTitle,
  parseWorkspaceLocation,
  prepareCardPanel,
  prepareTaskPanel,
  refreshDocuments,
  refreshPodcastEpisodes: (...args) => podcastSurface.refreshPodcastEpisodes(...args),
  // A closed Users address loads nothing.
  refreshUsersSurface: (...args) => (accessShell.isClosed("users") ? undefined : refreshUsersSurface(...args)),
  restoreDocumentFilters,
  renderWorkspaceNav: () => {
    syncWorkspaceNav();
    return {
      activeWorkspaceView: workspaceState.activeWorkspaceView,
      activeTasksSection: workspaceState.activeTasksSection,
    };
  },
  requestAnimationFrameImpl: requestAnimationFrame,
  resetCardPanel,
  resetTaskPanel,
  resolveTaskQueueRouteContext,
  resolveTemplateRouteEntity,
  searchInput,
  setActiveTasksSection: (section) => {
    workspaceState.activeTasksSection = section;
  },
  setActiveWorkspaceView: (view) => {
    workspaceState.activeWorkspaceView = view;
  },
  setRuntimeTemplateRoute,
  setTaskRouteContextFromRoute,
  setView,
  showLibrary,
  workspaceRouteFor,
});
surfaceBridge.setNavigationShell(navigationShell);
bindApplicationEvents({
  callbacks: {
    closeCardPanel,
    closeHistory,
    closeDiff,
    closeLightbox,
    closeQuickNav,
    closeSettingsMenu,
    closeSidebar,
    closeTaskPanel,
    createDocument,
    debounce,
    discardAllDrafts,
    discardDraft,
    handleWorkspaceEntityModalKeydown,
    isSettingsMenuOpen,
    navigateCanonicalWorkspace,
    onFilterChange,
    openHistory,
    openDocMenu,
    openQuickNav,
    refreshDocuments,
    refreshKnowledgeStatus,
    clearDocumentFilters,
    resizeDocumentTitle,
    saveAllDrafts,
    saveCurrentDocument,
    showCreate,
    showLibrary,
    showWorkspaceSurface,
    storeDraft,
    syncTitleToMarkdown,
    toggleViewMode,
    updateQuickNavMatches,
    updateSaveState,
    workspacePath,
  },
  documentRef: document,
  dom,
  navigationShell,
  surfaceBridge,
  windowRef: window,
  workspaceState,
});
// After every surface and shell listener: a click a surface already handled
// in place stays handled, every other in-app link becomes a route change.
bindInAppLinks({
  canLeaveCurrentDocument,
  documentRef: document,
  getActiveWorkspaceRoute,
  localDocPathFromHref,
  locationRef: window.location,
  navigateCanonicalWorkspace,
  openDocument,
  parseWorkspaceLocation,
});

// Ask for the role before the first route renders its data.
accessShell.refresh();
initializeAppShell({
  initialRoute: parseWorkspaceLocation(),
  loadDocuments,
  navigationShell,
  refreshChangesPanel,
  refreshKnowledgeStatus,
  refreshOperationsWorkSnapshot: (...args) =>
    startupOrchestration.refreshOperationsWorkSnapshot(...args),
  refreshUsersSurface,
  showLibrary,
  updateSaveState,
  windowRef: window,
});

// The inbox badge carries the persistent unprocessed count, so it refreshes
// once at startup even when the operator never opens the inbox.
inboxSurface.refreshInboxBadge();
// The Content queue badge counts posts waiting for Alexey's approval, so they
// show before anyone opens the section.
promotionSurface.refreshPromotionBadge();
// The Email queue badge counts the emails waiting on Alexey's approval, for
// the same reason. The queue is admin-only, so only a remembered admin asks at
// startup; an admin nothing remembers asks when the role arrives (onAdminAccess).
if (!accessShell.isClosed("email-queue")) emailQueueSurface.refreshEmailQueueBadge();

// Refresh "Saved · 2 min ago" every minute so the relative time stays current.
setInterval(() => {
  if (
    documentState.currentDoc &&
    editor.value === documentState.lastSavedContent
  ) {
    updateSaveState();
  }
}, 60000);
