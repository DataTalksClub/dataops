// The one photo an inventory item can carry. The image is private business
// data behind the admin-only inventory API, so it is fetched with the
// session like every other request and shown from an object URL; nothing
// here is a public image address. The list shows it in a fixed slot, the
// item record at a useful size with its add, replace and remove actions.
// An item without a photo shows a quiet glyph for its type in the same slot.
import { html } from "./shared.js";

export const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
// A phone photo is far larger than any slot that shows it: the longest edge
// is brought down to this before upload, which also keeps it under the limit.
const MAX_PHOTO_EDGE = 1600;
// What the picker offers. Without HEIC in the list an iPhone hands over a JPEG.
const PHOTO_ACCEPT = "image/jpeg,image/png,image/webp";

const GLYPH_STROKE = 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';
const glyph = (paths) => `<svg viewBox="0 0 24 24" ${GLYPH_STROKE} aria-hidden="true">${paths}</svg>`;
const GLYPHS = {
  computer: glyph('<rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 17v3"/>'),
  phone: glyph('<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>'),
  audio: glyph('<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1"/><rect x="17" y="14" width="4" height="6" rx="1"/>'),
  furniture: glyph('<path d="M6 11V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v5"/><path d="M4 11h16v5H4zM6 16v4M18 16v4"/>'),
  accessory: glyph('<path d="M9 3v5M15 3v5"/><path d="M7 8h10v4a5 5 0 0 1-10 0z"/><path d="M12 17v4"/>'),
  other: glyph('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>'),
};

const photoKey = (item) => (item.photo ? `${item.id}:${item.photo.version || ""}` : "");

/** The item's photo slot: its photo once loaded, the glyph of its type until then or without one. */
export function photoSlotMarkup(item, photos, className) {
  const key = photoKey(item);
  const url = key ? photos.cached(key) : "";
  return html`<span class="${className}${url ? " has-photo" : ""}"${key ? ` data-inv-photo="${key}"` : ""}>${
    url ? html`<img src="${url}" alt="" />` : GLYPHS[item.type] || GLYPHS.other}</span>`;
}

async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return globalThis.btoa(binary);
}

/** A large photo redrawn at MAX_PHOTO_EDGE as a JPEG; anything the browser cannot redraw goes up as it is. */
async function fitted(file) {
  const draw = globalThis.createImageBitmap;
  const doc = globalThis.document;
  if (!draw || !doc?.createElement) return file;
  try {
    const bitmap = await draw(file);
    const edge = Math.max(bitmap.width, bitmap.height);
    if (edge <= MAX_PHOTO_EDGE && file.size <= MAX_PHOTO_BYTES / 4) return file;
    const scale = Math.min(1, MAX_PHOTO_EDGE / edge);
    const canvas = doc.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    return blob || file;
  } catch {
    return file;
  }
}

export function createInventoryPhotos({ api, surface }) {
  // Loaded photos by item and version, as object URLs or the load in flight.
  const loaded = new Map();
  const path = (id) => `/inventory/${encodeURIComponent(id)}/photo`;

  function show(key, url) {
    for (const node of surface.querySelectorAll?.("[data-inv-photo]") || []) {
      if (node.dataset.invPhoto !== key || node.classList.contains("has-photo")) continue;
      node.classList.add("has-photo");
      node.innerHTML = html`<img src="${url}" alt="" />`;
    }
  }

  // After a render: every slot naming a photo that is not shown yet gets it.
  function fill() {
    const keys = new Set(Array.from(surface.querySelectorAll?.("[data-inv-photo]:not(.has-photo)") || [])
      .map((node) => node.dataset.invPhoto));
    for (const key of keys) {
      const known = loaded.get(key);
      if (typeof known === "string") show(key, known);
      else if (!known) {
        const id = key.slice(0, key.lastIndexOf(":"));
        const flight = api(path(id), { responseType: "blob" }).then((blob) => {
          const url = globalThis.URL.createObjectURL(blob);
          loaded.set(key, url);
          show(key, url);
        }).catch(() => { loaded.delete(key); });
        loaded.set(key, flight);
      }
    }
  }

  // The record's photo block: the photo or the placeholder, then its actions.
  function blockMarkup(item, { busy, escapeHtml }) {
    const state = busy ? ' aria-busy="true" aria-disabled="true"' : "";
    const button = (action, label) => html`<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-inv-photo-action="${action}"${state}>${label}</button>`;
    return html`<div class="inv-photo${item.photo ? "" : " inv-photo--empty"}" data-inv-photo-zone>
        ${photoSlotMarkup(item, photos, "inv-photo__frame")}
        <div class="inv-photo__actions">
          ${button("pick", item.photo ? "Replace photo" : "Add photo")}
          ${item.photo ? button("remove", "Remove photo") : ""}
          <input type="file" hidden accept="${PHOTO_ACCEPT}" data-inv-photo-input aria-label="Photo of ${escapeHtml(item.name)}" />
        </div>
      </div>`;
  }

  async function upload(id, file) {
    if (!/^image\//.test(file?.type || "")) throw new Error("choose a JPEG, PNG or WebP image");
    const photo = await fitted(file);
    if (photo.size > MAX_PHOTO_BYTES) throw new Error("the photo is larger than 4 MB");
    return api(path(id), {
      method: "PUT",
      body: JSON.stringify({ contentType: photo.type || file.type, contentBase64: await toBase64(photo) }),
    });
  }

  const remove = (id) => api(path(id), { method: "DELETE" });

  // The picker, drag and drop onto the block, and Remove, inside the record dialog.
  function bind(editor, { savePhoto, removePhoto }) {
    const idle = (node) => node && node.getAttribute?.("aria-disabled") !== "true";
    editor.addEventListener("click", (event) => {
      const button = event.target.closest?.("[data-inv-photo-action]");
      if (!idle(button)) return;
      if (button.dataset.invPhotoAction === "remove") void removePhoto();
      else editor.querySelector?.("[data-inv-photo-input]")?.click();
    });
    editor.addEventListener("change", (event) => {
      const input = event.target.closest?.("[data-inv-photo-input]");
      const file = input?.files?.[0];
      if (file) void savePhoto(file);
    });
    editor.addEventListener("dragover", (event) => {
      if (event.target.closest?.("[data-inv-photo-zone]")) event.preventDefault();
    });
    editor.addEventListener("drop", (event) => {
      if (!event.target.closest?.("[data-inv-photo-zone]")) return;
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) void savePhoto(file);
    });
  }

  const photos = { cached: (key) => (typeof loaded.get(key) === "string" ? loaded.get(key) : ""), fill, blockMarkup, upload, remove, bind };
  return photos;
}
