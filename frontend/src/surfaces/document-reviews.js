// "18 Jan 2027, 10:30 CET". Formatted here: the reviewer's page is served to
// anonymous visitors and may load only the modules its allowlist names.
const POSTED_AT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin", day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
});
function postedAt(value) {
  const parsed = new Date(String(value || ""));
  return Number.isNaN(parsed.getTime()) ? String(value || "") : POSTED_AT.format(parsed);
}

/** Threaded discussion shared by task editors and the external reviewer page. */
export function createDocumentReviewPanel({
  documentRef: doc,
  request,
  documentId,
  reviewToken = "",
  staff = true,
}) {
  const root = doc.createElement("section");
  root.className = "document-reviews dk-stack";
  root.setAttribute("aria-label", "Document comments and reviewers");
  const heading = node("h2", "Comments");
  const status = node("p", "Loading comments…");
  status.setAttribute("role", "status");
  const threads = node("div");
  const reviewers = node("div");
  root.append(heading, status, threads);
  const base = `/api/documents/${encodeURIComponent(documentId)}`;
  const call = (suffix, options = {}) =>
    request(`${base}${suffix}`, {
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(reviewToken ? { "x-document-review-token": reviewToken } : {}),
      },
    });
  function node(tag, text = "") {
    const el = doc.createElement(tag);
    el.textContent = text;
    return el;
  }
  function button(label, run) {
    const el = node("button", label);
    el.type = "button";
    el.className = "dk-button dk-button--secondary";
    el.addEventListener("click", async () => {
      el.disabled = true;
      try {
        await run();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        el.disabled = false;
      }
    });
    return el;
  }
  function form(label, submit, { quote = false } = {}) {
    const el = node("form");
    el.className = "dk-stack";
    const input = node("textarea");
    input.className = "dk-textarea";
    input.required = true;
    input.maxLength = 2000;
    input.setAttribute("aria-label", label);
    let quoteInput;
    if (quote) {
      quoteInput = node("input");
      quoteInput.className = "dk-input";
      quoteInput.maxLength = 1000;
      quoteInput.placeholder = "Quoted text (optional)";
      quoteInput.setAttribute("aria-label", "Quoted text (optional)");
      el.append(quoteInput);
    }
    const send = node("button", label);
    send.type = "submit";
    send.className = "dk-button dk-button--primary";
    // The button is as wide as its label, under the field it sends.
    const actions = node("div");
    actions.className = "dk-cluster";
    actions.append(send);
    el.append(input, actions);
    el.addEventListener("submit", async (event) => {
      event.preventDefault();
      send.disabled = true;
      try {
        await submit(input.value, quoteInput?.value || "");
        input.value = "";
        if (quoteInput) quoteInput.value = "";
      } catch (error) {
        status.textContent = error.message;
      } finally {
        send.disabled = false;
      }
    });
    return el;
  }
  async function refresh() {
    const data = await call("/comments");
    threads.replaceChildren();
    for (const thread of data.threads || []) {
      const article = node("article");
      article.className = "dk-card dk-stack";
      article.append(
        node("h3", thread.resolved ? "Resolved thread" : "Open thread"),
      );
      if (thread.quote) article.append(node("blockquote", thread.quote));
      for (const post of thread.posts) {
        // Who and when on one muted line, then what they said.
        const entry = node("div");
        const byline = node("p");
        byline.className = "dk-cluster";
        const when = node("time", postedAt(post.createdAt));
        when.className = "dk-muted";
        when.dateTime = post.createdAt;
        byline.append(node("strong", post.author.name), when);
        entry.append(byline, node("p", post.body));
        article.append(entry);
      }
      const resolve = node("div");
      resolve.className = "dk-cluster";
      article.append(resolve);
      resolve.append(
        button(
          thread.resolved ? "Reopen thread" : "Resolve thread",
          async () => {
            await call(`/comments/${encodeURIComponent(thread.id)}/resolve`, {
              method: "POST",
              body: JSON.stringify({
                resolved: !thread.resolved,
                version: thread.version,
              }),
            });
            await refresh();
          },
        ),
      );
      if (!thread.resolved)
        article.append(
          form("Reply", async (body) => {
            await call(`/comments/${encodeURIComponent(thread.id)}/reply`, {
              method: "POST",
              body: JSON.stringify({ body, version: thread.version }),
            });
            await refresh();
          }),
        );
      threads.append(article);
    }
    status.textContent = data.threads?.length
      ? "Comments up to date."
      : "No comments yet.";
  }
  root.append(
    form(
      "Add comment",
      async (body, quote) => {
        await call("/comments", {
          method: "POST",
          body: JSON.stringify({ body, quote }),
        });
        await refresh();
      },
      { quote: true },
    ),
  );
  const tools = node("div");
  tools.className = "dk-cluster";
  tools.append(button("Refresh comments", refresh));
  root.append(tools);
  if (staff && !reviewToken) {
    root.append(
      node("h2", "Reviewers"),
      node(
        "p",
        "Review links allow reading this document and commenting for 30 days.",
      ),
      reviewers,
    );
    const invite = node("form");
    invite.className = "dk-cluster";
    const name = node("input");
    name.className = "dk-input";
    name.required = true;
    name.maxLength = 120;
    name.placeholder = "Reviewer name";
    name.setAttribute("aria-label", "Reviewer name");
    const send = node("button", "Create review link");
    send.type = "submit";
    send.className = "dk-button dk-button--secondary";
    const link = node("input");
    link.className = "dk-input dk-mono";
    link.readOnly = true;
    link.hidden = true;
    link.setAttribute("aria-label", "New review link");
    invite.append(name, send, link);
    root.append(invite);
    invite.addEventListener("submit", async (event) => {
      event.preventDefault();
      send.disabled = true;
      try {
        const result = await call("/reviewers", {
          method: "POST",
          body: JSON.stringify({ name: name.value }),
        });
        link.value = new URL(
          result.reviewPath,
          doc.location?.origin ||
            globalThis.location?.origin ||
            "http://localhost",
        ).href;
        link.hidden = false;
        link.focus();
        link.select();
        status.textContent =
          "Review link created. Copy it now; it is shown only once.";
        await refreshReviewers();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        send.disabled = false;
      }
    });
    async function refreshReviewers() {
      const data = await call("/reviewers");
      reviewers.replaceChildren();
      for (const reviewer of data.reviewers || []) {
        const row = node(
          "p",
          `${reviewer.name} · expires ${reviewer.expiresAt} `,
        );
        row.append(
          button("Revoke access", async () => {
            await call(`/reviewers/${encodeURIComponent(reviewer.id)}`, {
              method: "DELETE",
            });
            await refreshReviewers();
            status.textContent = "Reviewer access revoked.";
          }),
        );
        reviewers.append(row);
      }
    }
    refreshReviewers().catch((error) => {
      status.textContent = error.message;
    });
  }
  refresh().catch((error) => {
    status.textContent = error.message;
  });
  return root;
}
