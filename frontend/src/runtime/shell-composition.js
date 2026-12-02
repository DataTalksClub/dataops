import { createAccountShell } from "../shell/account.js";
import { createPreferencesShell } from "../shell/preferences.js";

export function createApplicationShells(context) {
  const {
    canLeaveCurrentDocument,
    documentRef,
    dom,
    fetchImpl,
    HTMLElementClass,
    isOperationsWorkspaceVisible,
    refreshDocuments,
    showWorkspaceSurface,
    windowRef,
  } = context;
  const preferences = createPreferencesShell({
    documentRef,
    matchMedia: (query) => windowRef.matchMedia(query),
  });

  const account = createAccountShell({
    canLeaveCurrentDocument,
    documentRef,
    fetchImpl,
    historyButton: dom.historyButton,
    knowledgeStatusButton: dom.knowledgeStatusButton,
    HTMLElementClass,
    isOperationsWorkspaceVisible,
    locationRef: windowRef.location,
    refreshDocuments,
    showWorkspaceSurface,
    themeToggleButton: dom.themeToggleButton,
  });
  return { account, preferences };
}
