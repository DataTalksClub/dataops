import { formatApiError, mountMarketingFrame } from "./frame.js";
import { metricsSurfaceMarkup } from "./metrics.js";
import { berlinToday } from "./shared.js";

// Metrics at /metrics: tracked sites, their authority and the backlink audit.
export function createMetricsSurface(context) {
  const {
    documentList,
    documentRef,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;

  let generation = 0;

  async function renderMetricsSurface() {
    const doc = documentRef || globalThis.document;
    const today = typeof todayIsoDate === "function" ? todayIsoDate() : berlinToday();
    const mine = ++generation;

    let currentBacklinks = [];
    let currentStatus = "";

    const { body, surface } = mountMarketingFrame({
      doc,
      documentList,
      navigateCanonicalWorkspace,
      reload: () => loadMetrics(),
      onClick,
      onSubmit,
    });

    async function loadMetrics() {
      setRouteTitle("Metrics");
      try {
        const [sitesResult, backlinksResult] = await Promise.allSettled([
          request(workApiUrl("/api/marketing/sites")),
          request(workApiUrl("/api/marketing/backlinks")),
        ]);
        if (mine !== generation) return;
        const sitesPayload =
          sitesResult.status === "fulfilled"
            ? sitesResult.value
            : { items: [], ahrefsConfigured: false };
        const backlinksPayload =
          backlinksResult.status === "fulfilled"
            ? backlinksResult.value
            : { items: [], summary: {}, groups: {} };
        currentBacklinks = Array.isArray(backlinksPayload.items) ? backlinksPayload.items : [];
        const errors = [];
        if (sitesResult.status === "rejected") {
          errors.push(formatApiError(sitesResult.reason, "Could not load tracked websites."));
        }
        if (backlinksResult.status === "rejected") {
          errors.push(formatApiError(backlinksResult.reason, "Could not load backlink audit."));
        }
        body.innerHTML = metricsSurfaceMarkup(
          sitesPayload,
          backlinksPayload,
          currentStatus,
          errors.join(" "),
          today,
        );
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = metricsSurfaceMarkup(
          { items: [], ahrefsConfigured: false },
          { items: [], summary: {}, groups: {} },
          "",
          formatApiError(error, "Could not load marketing metrics."),
          today,
        );
      }
    }

    // Run a write, then reload with its outcome as the status line.
    function writeThenReload(write, success, failure) {
      write()
        .then((result) => {
          currentStatus = typeof success === "function" ? success(result) : success;
        })
        .catch((error) => {
          currentStatus = formatApiError(error, failure);
        })
        .then(loadMetrics);
    }

    function onClick(event) {
      for (const [opener, dialog] of [
        ["[data-mkt-open-add-site]", "[data-mkt-add-site-dialog]"],
        ["[data-mkt-open-record-authority]", "[data-mkt-record-authority-dialog]"],
        ["[data-mkt-open-add-backlink]", "[data-mkt-add-backlink-dialog]"],
      ]) {
        if (event.target.closest?.(opener)) {
          surface.querySelector(dialog)?.showModal?.();
          return;
        }
      }

      const removeSiteBtn = event.target.closest?.("[data-mkt-remove-site]");
      if (removeSiteBtn) {
        const domain = removeSiteBtn.getAttribute("data-mkt-remove-site");
        const version = Number(removeSiteBtn.getAttribute("data-mkt-version") || "1");
        writeThenReload(
          () => request(workApiUrl(`/api/marketing/sites/${encodeURIComponent(domain)}`, { version }), { method: "DELETE" }),
          `Removed tracked site ${domain}.`,
          "Could not remove site.",
        );
        return;
      }

      const refreshDrBtn = event.target.closest?.("[data-mkt-refresh-dr]");
      if (refreshDrBtn) {
        const domain = refreshDrBtn.getAttribute("data-mkt-refresh-dr");
        writeThenReload(
          () => request(
            workApiUrl(`/api/marketing/sites/${encodeURIComponent(domain)}/refresh-authority`),
            { method: "POST", body: JSON.stringify({}) },
          ),
          (res) => res?.status === "ok"
            ? `Updated Ahrefs DR for ${domain}: ${res.snapshot?.value}/100.`
            : `${domain}: ${res?.reason || "Ahrefs refresh unavailable."}`,
          "Could not refresh authority.",
        );
        return;
      }

      const checkOneBtn = event.target.closest?.("[data-mkt-check-backlink]");
      if (checkOneBtn) {
        const pairId = checkOneBtn.getAttribute("data-mkt-check-backlink");
        writeThenReload(
          () => request(workApiUrl("/api/marketing/backlinks/check"), {
            method: "POST",
            body: JSON.stringify({ ids: [pairId] }),
          }),
          `Checked link pair ${pairId}.`,
          "Could not check link pair.",
        );
        return;
      }

      const removeBacklinkBtn = event.target.closest?.("[data-mkt-remove-backlink]");
      if (removeBacklinkBtn) {
        const pairId = removeBacklinkBtn.getAttribute("data-mkt-remove-backlink");
        const version = Number(removeBacklinkBtn.getAttribute("data-mkt-version") || "1");
        writeThenReload(
          () => request(
            workApiUrl(`/api/marketing/backlinks/${encodeURIComponent(pairId)}`, { version }),
            { method: "DELETE" },
          ),
          `Removed link pair ${pairId}.`,
          "Could not remove link pair.",
        );
        return;
      }

      if (event.target.closest?.("[data-mkt-run-backlink-audit]")) {
        const ids = currentBacklinks.map((item) => item.id);
        if (!ids.length) {
          currentStatus = "No backlink pairs registered to check.";
          loadMetrics();
          return;
        }
        writeThenReload(
          async () => {
            let checked = 0;
            for (let i = 0; i < ids.length; i += 10) {
              const slice = ids.slice(i, i + 10);
              const res = await request(workApiUrl("/api/marketing/backlinks/check"), {
                method: "POST",
                body: JSON.stringify({ ids: slice }),
              });
              checked += res?.checked || slice.length;
            }
            return checked;
          },
          (checked) => `Backlink audit finished (${checked} pairs checked).`,
          "Backlink audit failed.",
        );
      }
    }

    async function onSubmit(form) {
      if (form.matches?.("[data-mkt-add-site-form]")) {
        const data = new FormData(form);
        await request(workApiUrl("/api/marketing/sites"), {
          method: "POST",
          body: JSON.stringify({
            domain: String(data.get("domain") || "").trim(),
            label: String(data.get("label") || "").trim() || undefined,
            notes: String(data.get("notes") || "").trim() || undefined,
          }),
        });
        form.closest("dialog")?.close?.();
        currentStatus = `Added tracked site ${String(data.get("domain") || "").trim()}.`;
        await loadMetrics();
        return;
      }

      if (form.matches?.("[data-mkt-record-authority-form]")) {
        const data = new FormData(form);
        const domain = String(data.get("domain") || "").trim().toLowerCase();
        const metricKey = String(data.get("metricKey") || "domain_rating");
        const provider = { domain_rating: "ahrefs", moz_da: "moz", seranking_da: "seranking" }[metricKey];
        const optional = (key) => String(data.get(key) || "").trim();
        await request(workApiUrl("/api/marketing/metrics"), {
          method: "POST",
          body: JSON.stringify({
            metricKey,
            scope: `domain:${domain}`,
            source: String(data.get("source") || "manual"),
            period: String(data.get("period") || today),
            value: Number(data.get("value")),
            observedAt: new Date().toISOString(),
            ...(provider ? { provider } : {}),
            ...(optional("metricVersion") ? { metricVersion: optional("metricVersion") } : {}),
            ...(optional("evidenceUrl") ? { evidenceUrl: optional("evidenceUrl") } : {}),
            ...(optional("note") ? { note: optional("note") } : {}),
          }),
        });
        form.closest("dialog")?.close?.();
        currentStatus = `Recorded ${metricKey} for ${domain}.`;
        await loadMetrics();
        return;
      }

      if (form.matches?.("[data-mkt-add-backlink-form]")) {
        const data = new FormData(form);
        await request(workApiUrl("/api/marketing/backlinks"), {
          method: "POST",
          body: JSON.stringify({
            sourceUrl: String(data.get("sourceUrl") || "").trim(),
            targetUrl: String(data.get("targetUrl") || "").trim(),
            outreachState: String(data.get("outreachState") || "not_contacted"),
            owner: String(data.get("owner") || "").trim() || undefined,
            notes: String(data.get("notes") || "").trim() || undefined,
          }),
        });
        form.closest("dialog")?.close?.();
        currentStatus = "Registered backlink pair.";
        await loadMetrics();
      }
    }

    await loadMetrics();
  }

  return { renderMetricsSurface };
}
