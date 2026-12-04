/**
 * In-place editors for the Content queue post cards. Editing keeps the card
 * where it is and turns only the post text into editors, the way each
 * platform composes: LinkedIn is one text with its "n / 3,000" count, X is
 * its thread composer (a textarea per post, the character ring, × to remove,
 * "+ Add post"), Threads and Substack Notes a textarea in their replica, an
 * email or chat message one textarea in place of its body.
 *
 * One draft per post holds every platform of a Typefully post: `li` is the
 * shared text (LinkedIn's, or the first platform's), `own` the platforms
 * with their own text, `platforms` where it goes. Editing the shared text
 * changes every platform without its own text; typing into another
 * platform's editor gives it its own text, and resetOwn() hands it back to
 * the shared text. composeBody turns the draft into the body as Mira writes
 * it (promotion-platform-copy.js). API: see the block at the top of
 * promotion-preview.js.
 */
import {
  LINKEDIN_LIMIT,
  X_LIMIT,
  contentFormat,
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
import {
  KIND_PLATFORM,
  TYPEFULLY_PLATFORMS as TYPEFULLY_ORDER,
  adaptShared,
  composeCopy,
  fixedPlatforms,
  isTypefullyChannel,
  parseCopy,
  platformPosts,
  threadPosts,
  unitPlatforms,
} from "./promotion-platform-copy.js";
import { renderSubstackNote, renderThreads } from "./promotion-replicas.js";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Circumference of the ring's r=8.5 circle. */
const RING_LENGTH = 53.4;
const THREADS_LIMIT = 500;

/** The editable state of a post. */
export function createDraft(unit, version) {
  const body = String(version?.body ?? unit?.body ?? "");
  const kind = unitKind(unit);
  if (kind === "mail") {
    const { subject, rest } = splitMailSubject(body);
    return { li: rest, x: [], subject };
  }
  if (!isTypefullyChannel(unit?.channel) || kind === "doc") return { li: body, x: [] };
  const { shared, own } = parseCopy(body);
  // Editing a post brings back any platform every post keeps (Alexey: "we always need threads and substack").
  const platforms = TYPEFULLY_ORDER.filter((key) => [...unitPlatforms(unit), ...fixedPlatforms(unit)].includes(key));
  return { li: shared, own: Object.fromEntries(Object.entries(own).map(([key, posts]) => [key, posts.slice()])), platforms };
}

/** What `platform` posts from the draft right now: its own text or the shared one. */
export function draftPosts(unit, draft, platform) {
  if (draft.own?.[platform]) return draft.own[platform];
  return platformPosts(unit, platform, draft.li);
}

/** Hand a platform back to the shared text. */
export function resetOwn(draft, platform) {
  if (draft.own) delete draft.own[platform];
}

const norm = (text) => String(text).replace(/\s+/g, " ").trim();

/**
 * The body Save writes. A Typefully post is the shared text plus a section
 * for each platform with its own text; own text that came back to the shared
 * text is dropped. A post whose first platform is X (an X-only channel) keeps
 * a single tweet as its shared text.
 */
export function composeBody(unit, draft) {
  const kind = unitKind(unit);
  const li = String(draft?.li ?? "");
  if (kind === "mail") return draft?.subject ? `Subject: ${draft.subject}\n\n${li}` : li;
  if (!draft?.platforms) return li;
  const own = {};
  for (const [platform, posts] of Object.entries(draft.own || {})) {
    const list = posts.map((post) => String(post).trim()).filter(Boolean);
    if (list.length && norm(list.join(" ")) !== norm(adaptShared(li, platform))) own[platform] = list;
  }
  let shared = li;
  if (draft.platforms[0] === "x" && own.x) {
    shared = own.x.length === 1 ? own.x[0] : "";
    if (own.x.length === 1) delete own.x;
  }
  return composeCopy({ shared, own, platforms: draft.platforms });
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
  // A platform's own text (or, until it is typed into, the shared text it gets).
  const typefully = Boolean(draft.platforms);
  const key = KIND_PLATFORM[platform];
  const startPosts = () => (typefully ? draftPosts(unit, draft, key).slice() : draft.x);
  /** Typing into a platform other than the first gives it its own text. */
  const own = (posts) => {
    if (typefully) (draft.own ||= {})[key] = posts;
  };
  if (platform === "x") {
    const tweets = startPosts();
    if (!tweets.length) tweets.push("");
    replica = el(documentRef, "div", "promo-post promo-x promo-x--compose");
    replica.setAttribute("aria-label", "X thread composer");
    const paint = (focusIndex = null) => {
      replica.textContent = "";
      fields.length = 0;
      tweets.forEach((tweet, index) => {
        const field = textarea(
          tweet,
          `Post ${index + 1} of ${tweets.length}`,
          index ? "Add another post" : "What's happening?",
        );
        const { ring, update } = characterRing(documentRef);
        field.addEventListener("input", () => {
          tweets[index] = field.value;
          own(tweets);
          update(field.value);
        });
        update(tweet);
        const tools = el(documentRef, "div", "promo-x__tools");
        tools.append(ring);
        if (tweets.length > 1) {
          const remove = el(documentRef, "button", "promo-x__remove", "×");
          remove.setAttribute("type", "button");
          remove.setAttribute("aria-label", `Remove post ${index + 1}`);
          remove.setAttribute("title", "Remove this post");
          remove.addEventListener("click", () => {
            tweets.splice(index, 1);
            own(tweets);
            paint(Math.max(0, index - 1));
          });
          tools.append(remove);
        }
        replica.append(xTweetFrame(documentRef, unit, [field, tools], { last: index === tweets.length - 1 }));
      });
      const add = el(documentRef, "div", "promo-x__add");
      const addButton = el(documentRef, "button", "");
      addButton.setAttribute("type", "button");
      addButton.append(el(documentRef, "span", "", "+"), documentRef.createTextNode("Add post"));
      addButton.addEventListener("click", () => {
        tweets.push("");
        own(tweets);
        paint(tweets.length - 1);
      });
      add.append(addButton);
      replica.append(add);
      schedule(() => {
        fields.forEach(fit);
        if (focusIndex !== null) fields[focusIndex]?.focus?.({ preventScroll: true });
      });
    };
    paint();
  } else if (platform === "threads" || platform === "substack") {
    const threads = platform === "threads";
    const field = textarea(startPosts().join("\n\n"), threads ? "Threads post text" : "Substack note text", threads ? "Start a thread..." : "Write a note");
    field.addEventListener("input", () => own(platform === "threads" ? threadPosts(field.value, THREADS_LIMIT) : [field.value]));
    replica = platform === "threads"
      ? renderThreads(documentRef, unit, [""], { textNodes: [field] })
      : renderSubstackNote(documentRef, unit, "", { textNode: field });
    schedule(() => fit(field));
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
