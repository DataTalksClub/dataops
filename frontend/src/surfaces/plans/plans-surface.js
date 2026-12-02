import { escapeHtml } from "../../core/html.js";
import { goalDetailMarkup } from "./goal.js";
import { formatApiError, mountPageFrame } from "./frame.js";
import { defaultPlanFilter, planDetailMarkup, planListMarkup } from "./plans.js";
import {
  berlinToday,
  html,
  normalizeGoalPayload,
  normalizePlanPayload,
  normalizePlansPayload,
  normalizeSnapshotsPayload,
  seriesKeyForGoal,
} from "./shared.js";

// Plans at /plans: the plan list filtered by status, a plan with its goals,
// its linked work (GET /api/plans/:id/work: Cards, campaigns and Tasks whose
// subject is the plan), notes and sources, and one goal's series.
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
  // The list's status tab survives reloads within the session. Until one is
  // picked, the list opens on the first tab that has a plan.
  let planFilter = null;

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
        workApiUrl("/api/metrics", {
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
    let listState = null;

    const { body, surface } = mountPageFrame({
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
        const plans = normalizePlansPayload(await request(workApiUrl("/api/plans")));
        const ownerNames = await ownerNamesPending;
        if (mine !== generation) return;
        listState = { plans, ownerNames };
        body.innerHTML = planListMarkup(plans, today, "", ownerNames, planFilter || defaultPlanFilter(plans));
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = planListMarkup([], today, formatApiError(error, "Could not load plans."), new Map(), planFilter || "active");
      }
    }

    async function loadPlanDetail(planId) {
      setRouteTitle(`Plans · ${planId}`);
      try {
        const payload = await request(
          workApiUrl(`/api/plans/${encodeURIComponent(planId)}`),
        );
        if (mine !== generation) return;
        const plan = normalizePlanPayload(payload);
        if (!plan) {
          body.innerHTML = html`<p class="dk-callout dk-callout--warning">Plan not found.</p>`;
          return;
        }
        setRouteTitle(`Plans · ${plan.title || plan.id}`);

        // The work linked to this plan: Cards, campaigns and subject Tasks.
        let work = {};
        let workError = "";
        try {
          work = await request(workApiUrl(`/api/plans/${encodeURIComponent(plan.id)}/work`));
        } catch (error) {
          workError = formatApiError(error, "Could not load this plan's work.");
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
        body.innerHTML = planDetailMarkup(plan, work, seriesMap, ownerNames, workError, today);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = retryCallout(formatApiError(error, "Could not load plan."));
      }
    }

    async function loadGoalDetail(planId, goalRef) {
      setRouteTitle(`Plans · ${goalRef}`);
      try {
        const [goalResult, planResult] = await Promise.allSettled([
          request(
            workApiUrl(
              `/api/plans/${encodeURIComponent(planId)}/goals/${encodeURIComponent(goalRef)}`,
            ),
          ),
          request(workApiUrl(`/api/plans/${encodeURIComponent(planId)}`)),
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

        setRouteTitle(`Plans · ${goal.title || goal.ref}`);
        body.innerHTML = goalDetailMarkup(plan, goal, snapshots);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = retryCallout(formatApiError(error, "Could not load goal."));
      }
    }

    async function loadCurrentRoute() {
      const planId = query?.get?.("planId") || params.planId;
      const goalRef = query?.get?.("goalRef") || params.goalRef;
      if (planId && goalRef) return loadGoalDetail(planId, goalRef);
      if (planId) return loadPlanDetail(planId);
      return loadPlanList();
    }

    function onClick(event) {
      if (event.target.closest?.("[data-mkt-open-new-plan]")) {
        surface.querySelector("[data-mkt-new-plan-dialog]")?.showModal?.();
        return;
      }
      const tab = event.target.closest?.("[data-mkt-plan-filter]");
      if (tab && listState) {
        planFilter = tab.getAttribute("data-mkt-plan-filter");
        body.innerHTML = planListMarkup(listState.plans, today, "", listState.ownerNames, planFilter);
      }
    }

    async function onSubmit(form) {
      if (form.matches?.("[data-mkt-new-plan-form]")) {
        const data = new FormData(form);
        const tags = String(data.get("tags") || "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        await request(workApiUrl("/api/plans"), {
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

      if (form.matches?.("[data-mkt-add-task-form]") && currentPlan) {
        // An ad-hoc Task through the ordinary Tasks API, linked to the plan.
        const data = new FormData(form);
        const description = String(data.get("description") || "").trim();
        if (!description) return;
        await request(workApiUrl("/api/tasks"), {
          method: "POST",
          body: JSON.stringify({
            description,
            date: String(data.get("date") || "").trim() || today,
            subject: { type: "plan", id: currentPlan.id },
          }),
        });
        await loadCurrentRoute();
        return;
      }

      if (form.matches?.("[data-mkt-note-form]") && currentPlan) {
        const data = new FormData(form);
        const text = String(data.get("text") || "").trim();
        if (!text) return;
        const ref = String(data.get("ref") || "").trim() || undefined;
        await request(
          workApiUrl(`/api/plans/${encodeURIComponent(currentPlan.id)}/notes`),
          {
            method: "POST",
            body: JSON.stringify({ text, ref, version: currentPlan.version }),
          },
        );
        await loadCurrentRoute();
      }
    }

    await loadCurrentRoute();
  }

  return { renderPlansSurface };
}
