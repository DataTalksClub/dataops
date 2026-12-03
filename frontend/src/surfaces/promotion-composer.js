/**
 * In-place editors for the Content queue post cards. Editing keeps the card
 * where it is and turns only the post text into editors, the way each
 * platform composes: LinkedIn is one text with its "n / 3,000" count, X is
 * its thread composer (a textarea per post, the character ring, × to remove,
 * "+ Add post"), an email or chat message one textarea in place of its body.
 *
 * One draft per post ({ li, x: [...] }) holds both platforms of a social
 * set, so the desk can switch the LinkedIn/X tab while editing and Save
 * writes both. composeBody turns the draft back into the body as Mira writes
 * it. API: see the block at the top of promotion-preview.js.
 */
import {
  LINKEDIN_LIMIT,
  X_LIMIT,
  contentFormat,
  postSections,
  postStage,
  renderChat,
  renderLinkedIn,
  renderMail,
  splitMailSubject,
  unitKind,
  xCharacterCount,
  xTweetFrame,
} from "./promotion-preview.js";
import { renderDocument } from "./promotion-document.js";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Circumference of the ring's r=8.5 circle. */
const RING_LENGTH = 53.4;

/** The editable state of a post: LinkedIn (or the whole body) and X's posts. */
export function createDraft(unit, version) {
  const body = String(version?.body ?? unit?.body ?? "");
  const kind = unitKind(unit);
  if (kind === "mail") {
    const { subject, rest } = splitMailSubject(body);
    return { li: rest, x: [], subject };
  }
  if (kind === "chat" || kind === "doc") return { li: body, x: [] };
  const sections = postSections(body);
  return { li: sections.li, x: sections.x.slice() };
}

/**
 * The body Save writes. A social set keeps one text while LinkedIn and a
 * single X post agree; otherwise it gets "LinkedIn", "X" or "X thread N"
 * sections, as Mira writes them.
 */
export function composeBody(unit, draft) {
  const kind = unitKind(unit);
  const li = String(draft?.li ?? "");
  const tweets = (draft?.x || []).map((tweet) => String(tweet).trim()).filter(Boolean);
  const xSections = () =>
    tweets.length === 1 ? [`X\n${tweets[0]}`] : tweets.map((tweet, index) => `X thread ${index + 1}\n${tweet}`);
  if (kind === "mail") return draft?.subject ? `Subject: ${draft.subject}\n\n${li}` : li;
  if (kind === "x") return tweets.length > 1 ? xSections().join("\n\n") : tweets[0] || "";
  if (kind !== "social") return li;
  if (!tweets.length || (tweets.length === 1 && tweets[0] === li.trim())) return li;
  return [`LinkedIn\n${li.trim()}`, ...xSections()].join("\n\n");
}

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fit(textarea) {
  if (!textarea.style) return;
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

/** X's character ring: blue, yellow under 20 left, red with the overflow. */
function characterRing(documentRef) {
  const ring = el(documentRef, "span", "promo-x__ring");
  const svg = documentRef.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  const circle = (className) => {
    const node = documentRef.createElementNS(SVG_NS, "circle");
    node.setAttribute("cx", "10");
    node.setAttribute("cy", "10");
    node.setAttribute("r", "8.5");
    node.setAttribute("class", className);
    return node;
  };
  const fill = circle("promo-x__ring-fill");
  svg.append(circle("promo-x__ring-track"), fill);
  const left = el(documentRef, "b", "");
  ring.append(svg, left);
  const update = (text) => {
    const count = xCharacterCount(text);
    const remaining = X_LIMIT - count;
    const tone = remaining < 0 ? " is-over" : remaining < 20 ? " is-warn" : "";
    fill.setAttribute("class", `promo-x__ring-fill${tone}`);
    fill.setAttribute("stroke-dasharray", `${(Math.min(1, count / X_LIMIT) * RING_LENGTH).toFixed(1)} ${RING_LENGTH}`);
    left.textContent = remaining < 20 ? String(remaining) : "";
    left.className = remaining < 0 ? "is-over" : "";
    ring.setAttribute("title", `${count} / ${X_LIMIT}`);
  };
  return { ring, update };
}

export function createEditor(documentRef, unit, { platform, draft, onSubmit, onCancel } = {}) {
  const fields = [];
  const getBody = () => composeBody(unit, draft);
  const textarea = (value, label, placeholder) => {
    const field = el(documentRef, "textarea", "promo-composer__text");
    field.value = value;
    field.setAttribute("aria-label", label);
    field.setAttribute("placeholder", placeholder);
    field.setAttribute("rows", "1");
    field.addEventListener("keydown", (event) => {
      event.stopPropagation?.();
      if (event.key === "Escape") onCancel?.();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault?.();
        onSubmit?.(getBody());
      }
    });
    field.addEventListener("input", () => fit(field));
    fields.push(field);
    return field;
  };

  let replica;
  if (platform === "x") {
    if (!draft.x.length) draft.x.push("");
    replica = el(documentRef, "div", "promo-post promo-x promo-x--compose");
    replica.setAttribute("aria-label", "X thread composer");
    const paint = (focusIndex = null) => {
      replica.textContent = "";
      fields.length = 0;
      draft.x.forEach((tweet, index) => {
        const field = textarea(
          tweet,
          `Post ${index + 1} of ${draft.x.length}`,
          index ? "Add another post" : "What's happening?",
        );
        const { ring, update } = characterRing(documentRef);
        field.addEventListener("input", () => {
          draft.x[index] = field.value;
          update(field.value);
        });
        update(tweet);
        const tools = el(documentRef, "div", "promo-x__tools");
        tools.append(ring);
        if (draft.x.length > 1) {
          const remove = el(documentRef, "button", "promo-x__remove", "×");
          remove.setAttribute("type", "button");
          remove.setAttribute("aria-label", `Remove post ${index + 1}`);
          remove.setAttribute("title", "Remove this post");
          remove.addEventListener("click", () => {
            draft.x.splice(index, 1);
            paint(Math.max(0, index - 1));
          });
          tools.append(remove);
        }
        replica.append(xTweetFrame(documentRef, unit, [field, tools], { last: index === draft.x.length - 1 }));
      });
      const add = el(documentRef, "div", "promo-x__add");
      const addButton = el(documentRef, "button", "");
      addButton.setAttribute("type", "button");
      addButton.append(el(documentRef, "span", "", "+"), documentRef.createTextNode("Add post"));
      addButton.addEventListener("click", () => {
        draft.x.push("");
        paint(draft.x.length - 1);
      });
      add.append(addButton);
      replica.append(add);
      schedule(() => {
        fields.forEach(fit);
        if (focusIndex !== null) fields[focusIndex]?.focus?.({ preventScroll: true });
      });
    };
    paint();
  } else {
    const label = { li: "LinkedIn post text", mail: "Email text", doc: "Article text" }[platform] || "Message text";
    const placeholder = platform === "li" ? "What do you want to talk about?" : platform === "doc" ? "Write the article" : "Write the message";
    const field = textarea(draft.li, label, placeholder);
    if (platform === "li") {
      const react = el(documentRef, "div", "promo-li__react");
      const count = el(documentRef, "span", "promo-li__count");
      const update = () => {
        const length = Array.from(field.value).length;
        count.textContent = `${length.toLocaleString("en")} / 3,000`;
        count.className = `promo-li__count${length > LINKEDIN_LIMIT ? " is-over" : ""}`;
      };
      field.addEventListener("input", () => {
        draft.li = field.value;
        update();
      });
      update();
      react.append(count, el(documentRef, "span", "promo-post__spacer"), el(documentRef, "span", "", "14 comments • 6 reposts"));
      replica = renderLinkedIn(documentRef, unit, draft.li, { textNode: field, reactNode: react });
    } else {
      field.addEventListener("input", () => {
        draft.li = field.value;
      });
      if (platform === "mail") replica = renderMail(documentRef, unit, composeBody(unit, draft), { textNode: field });
      else if (platform === "doc") {
        const format = contentFormat(unit);
        replica = renderDocument(documentRef, { title: format?.title || unit?.title, label: format?.label, textNode: field });
      } else replica = renderChat(documentRef, unit, draft.li, { textNode: field });
    }
    schedule(() => fit(field));
  }

  const element = postStage(documentRef, platform, replica);
  element.className += " is-editing";
  return {
    element,
    getBody,
    focus() {
      fields[0]?.focus?.({ preventScroll: true });
    },
  };
}

function schedule(fn) {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(fn);
  else setTimeout(fn, 0);
}
