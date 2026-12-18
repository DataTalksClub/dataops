import { copyButton, namedLink } from "../../core/record.js";

// The audience Q&A of an event Card (podcast, webinar, workshop,
// office-hours): the public room link, the presenter view, and the audience
// questions — live while the room is open, the saved copy once the "Close Q&A
// and save all audience questions" step has run. Course streams (pre-course
// Q&A, launch and office-hours streams) display the shared parent course
// room from GET /api/cards/:id (`sharedQna`), never their own stale
// per-child room. Cards without a room render nothing.
// A room is shown by its name; the address is one Copy away, never printed.
function roomRow(label, href, copyLabel) {
  const row = document.createElement("p");
  row.className = "card-qna__room";
  row.append(namedLink(label, href));
  if (copyLabel) row.append(copyButton(copyLabel, href));
  return row;
}

function effectiveCardQna(card) {
  return card?.sharedQna ?? card?.qna;
}

export function buildCardQnaAnnouncement(card) {
  const qnaUrl = effectiveCardQna(card)?.url?.trim();
  if (!qnaUrl) return "";
  // The DTC site Event page is where people register; a legacy Card keeps its Luma link.
  const named = (wanted) => (card.cardLinks || []).find((link) =>
    Boolean(link?.url?.trim()) && String(link?.name || "").trim().toLowerCase() === wanted);
  const regLink = named("event page") || named("luma");
  const datePart = card.anchorDate ? ` on ${String(card.anchorDate).slice(0, 10)}` : "";
  const lines = [`Join us for ${card.title || "our upcoming event"}${datePart}!`];
  if (regLink?.url?.trim()) lines.push("", `Register here: ${regLink.url.trim()}`);
  lines.push(regLink?.url?.trim() ? `Ask questions live: ${qnaUrl}` : `\nAsk questions live: ${qnaUrl}`);
  return lines.join("\n");
}

export function renderCardQna({ request, workApiUrl }, card) {
  const qna = effectiveCardQna(card);
  if (!qna?.url) return null;
  const section = document.createElement("section");
  section.className = "card-qna";
  section.dataset.cardQna = "";
  const heading = document.createElement("h4");
  heading.className = "card-subsection-title";
  heading.textContent = qna.questionsSavedAt ? "Audience Q&A (closed, questions saved)" : "Audience Q&A";
  section.append(heading, roomRow("Audience room", qna.url, "Copy audience link"));
  if (qna.presentUrl && !qna.questionsSavedAt) section.append(roomRow("Presenter view", qna.presentUrl));

  const isNativeWebsiteRoom = /^https:\/\/datatalks\.club\//i.test(String(qna.url || "").trim());
  if (!isNativeWebsiteRoom || qna.questionsSavedAt) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "dk-button dk-button--secondary dk-button--sm";
    toggle.dataset.cardQnaQuestions = "";
    const label = qna.questionsSavedAt && qna.questions ? `Show saved questions (${qna.questions.length})` : "Show audience questions";
    toggle.textContent = label;
    const list = document.createElement("ol");
    list.className = "card-qna__questions";
    list.hidden = true;
    const status = document.createElement("p");
    status.hidden = true;
    toggle.addEventListener("click", async () => {
      if (!list.hidden) {
        list.hidden = true;
        toggle.textContent = label;
        return;
      }
      toggle.disabled = true;
      try {
        const data = await request(workApiUrl(`/api/cards/${encodeURIComponent(card.id)}/qna/questions`));
        list.replaceChildren(...data.questions.map((question) => {
          const item = document.createElement("li");
          const score = question.score > 1 ? ` (+${question.score})` : "";
          const answered = question.status === "answered" ? " ✓ answered" : "";
          item.textContent = `${question.text} by ${question.authorName || "Anonymous"}${score}${answered}`;
          return item;
        }));
        status.hidden = data.questions.length > 0;
        status.textContent = data.questions.length ? "" : "No questions yet.";
        list.hidden = false;
        toggle.textContent = "Hide audience questions";
      } catch (error) {
        status.hidden = false;
        status.textContent = `Could not load questions: ${error?.message || error}`;
      } finally {
        toggle.disabled = false;
      }
    });
    section.append(toggle, status, list);
  }
  const announcementText = buildCardQnaAnnouncement(card);
  if (announcementText && !qna.questionsSavedAt) {
    const details = document.createElement("details");
    details.className = "card-qna__announcement";
    details.dataset.cardQnaAnnouncement = "";
    const summary = document.createElement("summary");
    summary.textContent = "Announcement with Q&A link";
    const pre = document.createElement("pre");
    pre.textContent = announcementText;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "dk-button dk-button--secondary dk-button--sm";
    copy.textContent = "Copy announcement";
    copy.addEventListener("click", async () => {
      try {
        await globalThis.navigator?.clipboard?.writeText(announcementText);
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Copy failed";
      }
    });
    details.append(summary, pre, copy);
    section.append(details);
  }
  return section;
}
