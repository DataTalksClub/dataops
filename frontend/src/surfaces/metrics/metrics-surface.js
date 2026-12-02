import { mountPageFrame } from "../plans/frame.js";
import { overviewMarkup, overviewUnavailableMarkup } from "./overview.js";

// Metrics at /metrics: one page over GET /api/metrics/overview.

export const OVERVIEW_WEEKS = 26;

export function createMetricsSurface(context) {
  const { documentList, documentRef, navigateCanonicalWorkspace, request, setRouteTitle, workApiUrl } = context;
  let generation = 0;

  async function renderMetricsSurface() {
    const doc = documentRef || globalThis.document;
    const mine = ++generation;
    const { body } = mountPageFrame({
      doc,
      documentList,
      navigateCanonicalWorkspace,
      reload: () => load(),
      // "See Feeds" scrolls to the table; a real fragment navigation would
      // re-route the page.
      onClick(event) {
        const jump = event.target.closest?.("[data-mtr-jump]");
        if (!jump) return;
        event.preventDefault();
        doc.getElementById?.(jump.getAttribute("data-mtr-jump"))?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      },
      async onSubmit() {},
    });

    async function load() {
      setRouteTitle("Metrics");
      try {
        const overview = await request(workApiUrl("/api/metrics/overview", { weeks: OVERVIEW_WEEKS }));
        if (mine !== generation) return;
        body.innerHTML = overviewMarkup(overview);
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = overviewUnavailableMarkup(error);
      }
    }

    await load();
  }

  return { renderMetricsSurface };
}
