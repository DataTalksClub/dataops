import { escapeHtml } from "../../core/html.js";
import { goalDetailMarkup, stepDetailMarkup } from "./detail.js";
import { formatApiError, mountMarketingFrame } from "./frame.js";
import { planDetailMarkup, planListMarkup } from "./plans.js";
import {
  berlinToday,
  html,
  normalizeGoalPayload,
  normalizePlanPayload,
  normalizePlansPayload,
  normalizeSnapshotsPayload,
  normalizeStepPayload,
  normalizeStepsPayload,
  seriesKeyForGoal,
} from "./shared.js";

function isoWeek(date) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const year = day.getUTCFullYear();
  const week = Math.ceil(((+day - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

// Plans at /plans: the plan list, a plan with its goals and steps, one goal's
// series, and a step's brief and scheduling.
export function createPlansSurface(context) {
  const {
    documentList,
    documentRef,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;

  let generation = 0;
  let ownerNamesPromise = null;

  // Owner ids resolve to names through the safe team directory, fetched once
  // per session. A failed read is not cached and degrades to "Unknown user".
  function loadOwnerNames() {
    ownerNamesPromise ||= request(workApiUrl("/api/team-members")).then(
      (directory) => new Map(
        (directory?.teamMembers || []).filter((member) => member?.id && member.name).map((member) => [member.id, member.name]),
      ),
      () => {
        ownerNamesPromise = null;
        return new Map();
      },
    );
    return ownerNamesPromise;
  }

  async function fetchSeriesForGoal(goal) {
    if (!goal?.metricKey || !goal?.scope) return [];
    try {
      const payload = await request(
        workApiUrl("/api/marketing/metrics", {
          metricKey: goal.metricKey,
          scope: goal.scope,
          ...(goal.source ? { source: goal.source } : {}),
        }),
      );
      return normalizeSnapshotsPayload(payload);
    } catch {
      return [];
    }
  }

  async function renderPlansSurface() {
    const doc = documentRef || globalThis.document;
    const route = getActiveWorkspaceRoute?.() || { path: "/plans", params: new URLSearchParams() };
    const params = route.pathParams || {};
    const query = route.params || new URLSearchParams();
    const today = typeof todayIsoDate === "function" ? todayIsoDate() : berlinToday();
    const mine = ++generation;

    let currentPlan = null;
    let currentSteps = [];
    let currentGoalSeriesMap = new Map();
    let currentOwnerNames = new Map();
    let activeStepTab = "all";
    let currentStep = null;
    let currentUtmResult = "";

    const { body, surface } = mountMarketingFrame({
      doc,
      documentList,
      navigateCanonicalWorkspace,
      reload: () => loadCurrentRoute(),
      onClick,
      onSubmit,
    });

    function retryCallout(message) {
      return html`<div class="dk-callout dk-callout--warning" role="status">
        ${escapeHtml(message)}
        <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
      </div>`;
    }

    async function loadPlanList() {
      setRouteTitle("Plans");
      try {
        const ownerNamesPending = loadOwnerNames();
        const [plansResult, stepsResult] = await Promise.allSettled([
          request(workApiUrl("/api/marketing/plans")),
          request(workApiUrl("/api/marketing/steps", { week: isoWeek(today) })),
        ]);
        const ownerNames = await ownerNamesPending;
        if (mine !== generation) return;
        if (plansResult.status === "rejected") throw plansResult.reason;
        const plans = normalizePlansPayload(plansResult.value);
        const dueSteps = stepsResult.status === "fulfilled"
          ? normalizeStepsPayload(stepsResult.value) : null;
        const loadError = stepsResult.status === "rejected"
          ? `Due this week is unavailable. ${formatApiError(stepsResult.reason, "Could not load marketing steps.")}`
          : "";
        body.innerHTML = planListMarkup(plans, today, loadError, dueSteps, ownerNames);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = planListMarkup([], today, formatApiError(error, "Could not load marketing plans."));
      }
    }

    async function loadPlanDetail(planId) {
      setRouteTitle(`Plans · ${planId}`);
      try {
        const payload = await request(
          workApiUrl(`/api/marketing/plans/${encodeURIComponent(planId)}`),
        );
        if (mine !== generation) return;
        const plan = normalizePlanPayload(payload);
        if (!plan) {
          body.innerHTML = html`<p class="dk-callout dk-callout--warning">Plan not found.</p>`;
          return;
        }
        setRouteTitle(`Plans · ${plan.title || plan.id}`);

        let steps = Array.isArray(plan.steps) ? plan.steps : null;
        if (!steps) {
          try {
            const stepsPayload = await request(
              workApiUrl("/api/marketing/steps", { plan: plan.id }),
            );
            steps = normalizeStepsPayload(stepsPayload);
          } catch {
            steps = [];
          }
        }
        if (mine !== generation) return;

        const seriesMap = new Map();
        const goalsNeedingSeries = (plan.goals || []).filter(
          (g) => !Array.isArray(g.snapshots) && !Array.isArray(g.series),
        );
        if (goalsNeedingSeries.length) {
          const results = await Promise.all(
            goalsNeedingSeries.map(async (g) => [seriesKeyForGoal(g), await fetchSeriesForGoal(g)]),
          );
          for (const [key, series] of results) seriesMap.set(key, series);
        }
        if (mine !== generation) return;

        const ownerNames = await loadOwnerNames();
        if (mine !== generation) return;

        currentPlan = plan;
        currentSteps = steps;
        currentGoalSeriesMap = seriesMap;
        currentOwnerNames = ownerNames;
        body.innerHTML = planDetailMarkup(plan, steps, seriesMap, activeStepTab, ownerNames);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = retryCallout(formatApiError(error, "Could not load plan."));
      }
    }

    async function loadGoalDetail(planId, goalRef) {
      setRouteTitle(`Plans · ${goalRef}`);
      try {
        const [goalResult, planResult, stepsResult] = await Promise.allSettled([
          request(
            workApiUrl(
              `/api/marketing/plans/${encodeURIComponent(planId)}/goals/${encodeURIComponent(goalRef)}`,
            ),
          ),
          request(workApiUrl(`/api/marketing/plans/${encodeURIComponent(planId)}`)),
          request(workApiUrl("/api/marketing/steps", { plan: planId })),
        ]);
        if (mine !== generation) return;

        const plan =
          planResult.status === "fulfilled" ? normalizePlanPayload(planResult.value) : null;
        let goal = null;
        let snapshots = [];

        if (goalResult.status === "fulfilled") {
          const normalized = normalizeGoalPayload(goalResult.value);
          goal = normalized?.goal || null;
          snapshots = normalized?.snapshots || [];
        } else if (plan) {
          goal = (plan.goals || []).find((g) => g.ref === goalRef) || null;
        }

        if (!goal) {
          const msg =
            goalResult.status === "rejected"
              ? formatApiError(goalResult.reason, "Goal not found.")
              : "Goal not found.";
          body.innerHTML = html`<div class="dk-callout dk-callout--warning" role="status">${escapeHtml(msg)}</div>`;
          return;
        }

        if (!snapshots.length) {
          snapshots = await fetchSeriesForGoal(goal);
          if (mine !== generation) return;
        }

        const allSteps =
          stepsResult.status === "fulfilled" ? normalizeStepsPayload(stepsResult.value) : [];
        const publishedSteps = allSteps.filter((s) => {
          const isPublished = s.status === "published" || s.status === "done" || Boolean(s.publishedAt);
          if (!isPublished) return false;
          if (Array.isArray(s.goalRefs) && s.goalRefs.length) {
            return s.goalRefs.includes(goalRef);
          }
          return true;
        });

        setRouteTitle(`Plans · ${goal.title || goal.ref}`);
        body.innerHTML = goalDetailMarkup(plan, goal, snapshots, publishedSteps);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = retryCallout(formatApiError(error, "Could not load goal."));
      }
    }

    async function loadStepDetail(stepId) {
      setRouteTitle(`Plans · ${stepId}`);
      try {
        const payload = await request(
          workApiUrl(`/api/marketing/steps/${encodeURIComponent(stepId)}`),
        );
        if (mine !== generation) return;
        const step = normalizeStepPayload(payload);
        if (!step) {
          body.innerHTML = html`<p class="dk-callout dk-callout--warning">Step not found.</p>`;
          return;
        }
        currentStep = step;
        let plan = payload?.plan || null;
        if (!plan && step.planId) {
          try {
            plan = normalizePlanPayload(
              await request(workApiUrl(`/api/marketing/plans/${encodeURIComponent(step.planId)}`)),
            );
          } catch {
            plan = null;
          }
        }
        if (mine !== generation) return;
        setRouteTitle(`Plans · ${step.title || step.id}`);
        body.innerHTML = stepDetailMarkup(step, plan, currentUtmResult);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = retryCallout(formatApiError(error, "Could not load step."));
      }
    }

    async function loadCurrentRoute() {
      const planId = query?.get?.("planId") || params.planId;
      const goalRef = query?.get?.("goalRef") || params.goalRef;
      const stepId = query?.get?.("stepId") || params.stepId;
      if (planId && goalRef) return loadGoalDetail(planId, goalRef);
      if (planId) return loadPlanDetail(planId);
      if (stepId) return loadStepDetail(stepId);
      return loadPlanList();
    }

    function onClick(event) {
      const stepTab = event.target.closest?.("[data-mkt-step-tab]");
      if (stepTab && currentPlan) {
        activeStepTab = stepTab.getAttribute("data-mkt-step-tab") || "all";
        body.innerHTML = planDetailMarkup(
          currentPlan,
          currentSteps,
          currentGoalSeriesMap,
          activeStepTab,
          currentOwnerNames,
        );
        return;
      }
      if (event.target.closest?.("[data-mkt-open-new-plan]")) {
        surface.querySelector("[data-mkt-new-plan-dialog]")?.showModal?.();
        return;
      }
      if (event.target.closest?.("[data-mkt-open-add-step]")) {
        surface.querySelector("[data-mkt-add-step-dialog]")?.showModal?.();
      }
    }

    async function onSubmit(form) {
      if (form.matches?.("[data-mkt-new-plan-form]")) {
        const data = new FormData(form);
        const tags = String(data.get("tags") || "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        await request(workApiUrl("/api/marketing/plans"), {
          method: "POST",
          body: JSON.stringify({
            id: String(data.get("id") || "").trim(),
            title: String(data.get("title") || "").trim(),
            objective: String(data.get("objective") || "").trim() || undefined,
            startDate: String(data.get("startDate") || "").trim() || undefined,
            endDate: String(data.get("endDate") || "").trim() || undefined,
            tags,
          }),
        });
        form.closest("dialog")?.close?.();
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-add-step-form]") && currentPlan) {
        const data = new FormData(form);
        await request(
          workApiUrl(`/api/marketing/plans/${encodeURIComponent(currentPlan.id)}/steps`),
          {
            method: "POST",
            body: JSON.stringify({
              version: currentPlan.version,
              title: String(data.get("title") || "").trim(),
              targetType: String(data.get("targetType") || "new"),
              kind: String(data.get("kind") || "content"),
              size: String(data.get("size") || "S"),
              targetUrl: String(data.get("targetUrl") || "").trim() || undefined,
              primaryKeyword: String(data.get("primaryKeyword") || "").trim() || undefined,
              doneCriteria: String(data.get("doneCriteria") || "").trim(),
              brief: String(data.get("brief") || "").trim() || undefined,
            }),
          },
        );
        form.closest("dialog")?.close?.();
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-note-form]") && currentPlan) {
        const data = new FormData(form);
        const text = String(data.get("text") || "").trim();
        if (!text) return;
        const ref = String(data.get("ref") || "").trim() || undefined;
        await request(
          workApiUrl(`/api/marketing/plans/${encodeURIComponent(currentPlan.id)}/notes`),
          {
            method: "POST",
            body: JSON.stringify({ text, ref, version: currentPlan.version }),
          },
        );
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-schedule-form]") && currentStep) {
        const data = new FormData(form);
        await request(
          workApiUrl(`/api/marketing/steps/${encodeURIComponent(currentStep.id)}/schedule`),
          {
            method: "POST",
            body: JSON.stringify({
              version: currentStep.version,
              ...Object.fromEntries(["template", "assignee", "linkCardId", "publishTaskId", "campaignRowId"]
                .map((key) => [key, String(data.get(key) || "").trim() || undefined])),
              publishDate: String(data.get("publishDate") || ""),
              mode: String(data.get("mode") || "card"),
            }),
          },
        );
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-live-form]") && currentStep) {
        const data = new FormData(form);
        await request(
          workApiUrl(`/api/marketing/steps/${encodeURIComponent(currentStep.id)}/live`),
          {
            method: "POST",
            body: JSON.stringify({
              version: currentStep.version,
              url: String(data.get("url") || "").trim() || undefined,
              date: String(data.get("date") || "").trim() || undefined,
            }),
          },
        );
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-drop-form]") && currentStep) {
        const data = new FormData(form);
        await request(
          workApiUrl(`/api/marketing/steps/${encodeURIComponent(currentStep.id)}/drop`),
          {
            method: "POST",
            body: JSON.stringify({
              version: currentStep.version,
              reason: String(data.get("reason") || "").trim(),
            }),
          },
        );
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-utm-form]") && currentStep) {
        const data = new FormData(form);
        const source = String(data.get("source") || "linkedin");
        const payload = await request(
          workApiUrl(`/api/marketing/steps/${encodeURIComponent(currentStep.id)}/utm`, { source }),
        );
        currentUtmResult = payload.url;
        await loadCurrentRoute();
      }
    }

    await loadCurrentRoute();
  }

  return { renderPlansSurface };
}
