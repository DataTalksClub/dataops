import { createDisclosureMemory, recordSkeletonMarkup } from "../../core/record.js";
import { goalDetailMarkup } from "./goal.js";
import { formatApiError, mountPageFrame } from "./frame.js";
import { defaultPlanFilter, planDetailMarkup, planListMarkup } from "./plans.js";
import {
  berlinToday,
  normalizeGoalPayload,
  normalizePlanPayload,
  normalizePlansPayload,
  normalizeSnapshotsPayload,
  recordProblemMarkup,
  seriesKeyForGoal,
} from "./shared.js";

// Plans at /plans: the plan list filtered by status, a plan with its goals,
// its linked work (GET /api/plans/:id/work: Cards, campaigns and Tasks whose
// subject is the plan), notes and sources, and one goal's series. A plan and
// a goal are record pages (core/record.js): each owns the canvas, with the
// way back named after where it goes.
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
  // Which closed rows (Notes, Sources, Measurements) a person opened on a
  // record, so adding a note or a task does not close them again.
  const disclosures = createDisclosureMemory();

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

  // Metric names come from the vocabulary, fetched once per session. A
  // failed read is not cached; the goal then shows the key in plain words.
  let metricLabelsPromise = null;
  function loadMetricLabels() {
    metricLabelsPromise ||= request(workApiUrl("/api/metrics/vocabulary")).then(
      (vocabulary) => new Map((vocabulary?.metrics || []).filter((metric) => metric?.key && metric.label).map((metric) => [metric.key, metric.label])),
      () => {
        metricLabelsPromise = null;
        return new Map();
      },
    );
    return metricLabelsPromise;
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

    const routePlanId = query?.get?.("planId") || params.planId;
    const routeGoalRef = query?.get?.("goalRef") || params.goalRef;
    const recordKey = routeGoalRef ? `${routePlanId}/${routeGoalRef}` : routePlanId;
    const isOpen = (key) => disclosures.isOpen(recordKey, key);

    let currentPlan = null;
    let listState = null;

    const { body, surface } = mountPageFrame({
      doc,
      documentList,
      navigateCanonicalWorkspace,
      reload: () => loadCurrentRoute(),
      onClick,
      onSubmit,
      loadingHtml: routePlanId ? recordSkeletonMarkup(routeGoalRef ? "Loading goal" : "Loading plan") : "",
    });
    // A toggle does not bubble: listen on the way down.
    surface.addEventListener("toggle", (event) => {
      const key = event.target?.getAttribute?.("data-mkt-disclosure");
      if (key) disclosures.set(recordKey, key, Boolean(event.target.open));
    }, true);

    // The record that could not be shown, where it would have been.
    function problemMarkup(kind, error, back) {
      const missing = error?.status === 404;
      return recordProblemMarkup({
        back,
        context: kind,
        title: missing ? `${kind} not found` : `${kind} could not be loaded`,
        message: missing
          ? `Nothing is at this address. The ${kind.toLowerCase()} may have been renamed or removed.`
          : formatApiError(error, "The server did not answer. Try again."),
        retry: !missing,
      });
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
      setRouteTitle("Plans");
      try {
        // The plan, its linked work and the owner names depend only on the
        // route's plan id, so they are read together; only the goal series
        // wait for the plan, which names the goals.
        const settled = (read) => read.then((value) => ({ value }), (error) => ({ error }));
        const workRead = settled(request(workApiUrl(`/api/plans/${encodeURIComponent(planId)}/work`)));
        const ownersRead = settled(loadOwnerNames());
        const payload = await request(
          workApiUrl(`/api/plans/${encodeURIComponent(planId)}`),
        );
        if (mine !== generation) return;
        const plan = normalizePlanPayload(payload);
        if (!plan) {
          body.innerHTML = problemMarkup("Plan", { status: 404 }, { label: "Plans", href: "/plans" });
          return;
        }
        setRouteTitle(`Plans · ${plan.title || plan.id}`);

        const seriesMap = new Map();
        const goalsNeedingSeries = (plan.goals || []).filter(
          (g) => !Array.isArray(g.snapshots) && !Array.isArray(g.series),
        );
        const [workResult, ownersResult, seriesResults] = await Promise.all([
          workRead,
          ownersRead,
          Promise.all(goalsNeedingSeries.map(async (g) => [seriesKeyForGoal(g), await fetchSeriesForGoal(g)])),
        ]);
        if (mine !== generation) return;
        for (const [key, series] of seriesResults) seriesMap.set(key, series);
        // The work linked to this plan: Cards, campaigns and subject Tasks.
        const work = workResult.error ? {} : workResult.value;
        const workError = workResult.error ? formatApiError(workResult.error, "Could not load this plan's work.") : "";
        if (ownersResult.error) throw ownersResult.error;
        const ownerNames = ownersResult.value;

        currentPlan = plan;
        body.innerHTML = planDetailMarkup(plan, work, seriesMap, ownerNames, workError, today, isOpen);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = problemMarkup("Plan", error, { label: "Plans", href: "/plans" });
      }
    }

    async function loadGoalDetail(planId, goalRef) {
      setRouteTitle("Plans");
      try {
        const ownersRead = loadOwnerNames();
        const labelsRead = loadMetricLabels();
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

        // The way back from a goal is its plan, named when the plan loaded.
        const back = { label: plan?.title || "Plan", href: `/plans/${encodeURIComponent(planId)}` };
        if (!goal) {
          const reason = goalResult.status === "rejected" ? goalResult.reason : { status: 404 };
          body.innerHTML = problemMarkup("Goal", reason, back);
          return;
        }

        if (!snapshots.length) snapshots = await fetchSeriesForGoal(goal);
        const [ownerNames, metricLabels] = await Promise.all([ownersRead, labelsRead]);
        if (mine !== generation) return;

        setRouteTitle(`Plans · ${goal.title || goal.ref}`);
        const named = { ...goal, metricLabel: metricLabels.get(goal.metricKey) };
        body.innerHTML = goalDetailMarkup(plan, named, snapshots, ownerNames, today, isOpen);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = problemMarkup("Goal", error, { label: "Plan", href: `/plans/${encodeURIComponent(planId)}` });
      }
    }

    async function loadCurrentRoute() {
      if (routePlanId && routeGoalRef) return loadGoalDetail(routePlanId, routeGoalRef);
      if (routePlanId) return loadPlanDetail(routePlanId);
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
