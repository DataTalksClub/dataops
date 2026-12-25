// What a navigation shows and asks for, recorded while it happens.

// Records, inside the page, every distinct thing the content area shows: its
// headings plus any loading message, written or announced. The recorder living through the click is
// itself the proof that the application was not reloaded.
async function recordStates(page) {
  await page.evaluate(() => {
    const main = document.querySelector('#document-list');
    const snapshot = () => {
      const visible = (element) => element.offsetParent !== null;
      const headings = [...main.querySelectorAll('h1,h2')].filter(visible).map((element) => element.textContent.trim());
      // A skeleton carries its message as its accessible name, not as text.
      const skeletons = [...main.querySelectorAll('[role="status"][aria-label^="Loading"]')].filter(visible)
        .map((element) => element.getAttribute('aria-label'));
      const loading = [...new Set([...((main.innerText || '').match(/Loading[^\n.…]*/g) || []), ...skeletons])];
      return JSON.stringify({ headings, loading });
    };
    window.__recordLinkStates = [snapshot()];
    new MutationObserver(() => {
      const next = snapshot();
      const states = window.__recordLinkStates;
      if (states[states.length - 1] !== next) states.push(next);
    }).observe(main, { childList: true, subtree: true, characterData: true, attributes: true });
  });
}

const statesOf = (page) => page.evaluate(() => window.__recordLinkStates.map((state) => JSON.parse(state)));

// The API requests and page loads from here on. `timeline` keeps when each
// request started and when its response was complete, so a test can tell
// reads made together from reads made one after another.
function watchApi(page) {
  const requests = [];
  const documents = [];
  const timeline = [];
  const pending = new Map();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.resourceType() === 'document') documents.push(url.pathname);
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/telemetry')) {
      const entry = { request: `${request.method()} ${url.pathname}${url.search}`, startedAt: Date.now(), finishedAt: null };
      requests.push(entry.request);
      timeline.push(entry);
      pending.set(request, entry);
    }
  });
  const finish = (request) => {
    const entry = pending.get(request);
    if (entry) entry.finishedAt = Date.now();
  };
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
  return { requests, documents, timeline };
}

// The reads that began only after an earlier read had answered: a request
// chain. Empty when every read started in one wave.
function chainedReads(timeline) {
  const firstAnswer = Math.min(...timeline.map((entry) => entry.finishedAt ?? Infinity));
  return timeline.filter((entry) => entry.startedAt >= firstAnswer).map((entry) => entry.request);
}

// Puts a plain link to an in-app address on the current page, as any surface
// or message might carry one, and returns its locator.
async function addLink(page, href) {
  await page.evaluate((address) => {
    const anchor = document.createElement('a');
    anchor.href = address;
    anchor.textContent = 'Synthetic link';
    anchor.setAttribute('data-synthetic-link', '');
    document.querySelector('#document-list').prepend(anchor);
  }, href);
  return page.locator('a[data-synthetic-link]').first();
}

module.exports = { addLink, chainedReads, recordStates, statesOf, watchApi };
