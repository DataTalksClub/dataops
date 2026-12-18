import { createDocumentReviewPanel } from '../document-reviews.js';

const drafts = new Map();
const workspaces = new WeakMap();
/** Plain text/Markdown task documents; DOM text APIs keep transcript content inert. */
export function renderTaskDocuments({ task, request, workApiUrl }) {
  let cached = workspaces.get(request);
  if (!cached) { cached = new Map(); workspaces.set(request, cached); }
  if (cached.has(task.id)) return cached.get(task.id);
  const section = document.createElement('section');
  cached.set(task.id, section);
  if (cached.size > 20) cached.delete(cached.keys().next().value);
  section.className = 'task-documents card-docs';
  section.setAttribute('aria-label', 'Task documents');
  const status = document.createElement('p');
  status.className = 'dk-hint card-docs__status'; status.setAttribute('role', 'status');
  const list = document.createElement('div'); list.className = 'card-docs__list';
  const form = document.createElement('form'); form.className = 'card-docs__form';
  const kind = document.createElement('select'); kind.className = 'dk-select card-docs__select';
  kind.setAttribute('aria-label', 'Document kind');
  for (const value of ['transcript', 'timecodes', 'summary', 'note']) {
    const option = document.createElement('option'); option.value = value; option.textContent = value[0].toUpperCase() + value.slice(1); kind.append(option);
  }
  const title = document.createElement('input'); title.className = 'dk-input card-docs__title-input';
  title.placeholder = 'Document title'; title.setAttribute('aria-label', 'New document title'); title.required = true; title.maxLength = 200;
  const create = document.createElement('button'); create.type = 'submit'; create.className = 'dk-button dk-button--secondary'; create.textContent = 'Create document';
  const fields = document.createElement('div'); fields.className = 'card-docs__fields'; fields.append(kind, title);
  const actions = document.createElement('div'); actions.className = 'card-docs__actions'; actions.append(create);
  form.append(fields, actions);
  form.addEventListener('submit', async event => {
    event.preventDefault(); create.disabled = true;
    try {
      const result = await request(workApiUrl('/api/documents'), { method: 'POST', body: JSON.stringify({ taskId: task.id, kind: kind.value, title: title.value, content: '' }) });
      title.value = ''; await load(result.document.id); status.textContent = 'Document created.';
    } catch (error) { status.textContent = error.message || 'Could not create document.'; }
    finally { create.disabled = false; }
  });
  function editor(doc, open) {
    const draft = drafts.get(doc.id);
    if (draft) doc = { ...doc, version: draft.version };
    const details = document.createElement('details'); details.className = 'card-docs__item'; details.open = open || !!draft;
    const summary = document.createElement('summary'); summary.className = 'card-docs__item-title'; summary.textContent = `${doc.title} · ${doc.kind}`;
    const name = document.createElement('input'); name.className = 'dk-input card-docs__rename';
    name.value = draft?.title ?? doc.title; name.maxLength = 200; name.setAttribute('aria-label', 'Document title');
    const text = document.createElement('textarea'); text.className = 'dk-textarea card-docs__editor';
    text.value = draft?.content ?? doc.content; text.rows = 16; text.setAttribute('aria-label', 'Document content');
    const remember = () => drafts.set(doc.id, { title: name.value, content: text.value, version: doc.version });
    name.addEventListener('input', remember); text.addEventListener('input', remember);
    const save = document.createElement('button'); save.type = 'button'; save.className = 'dk-button dk-button--primary dk-button--sm'; save.textContent = 'Save document';
    const feedback = document.createElement('p'); feedback.className = 'dk-hint card-docs__feedback'; feedback.setAttribute('role', 'status');
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const result = await request(workApiUrl(`/api/documents/${encodeURIComponent(doc.id)}`), {
          method: 'PUT',
          body: JSON.stringify({ title: name.value, content: text.value, version: doc.version }),
        });
        doc = result.document; drafts.delete(doc.id); summary.textContent = `${doc.title} · ${doc.kind}`;
        feedback.textContent = 'Saved.';
      } catch (error) { feedback.textContent = `${error.message || 'Could not save.'} Your text is still here. Copy it before reloading if another person changed the document.`; }
      finally { save.disabled = false; }
    });
    const exports = document.createElement('div'); exports.className = 'card-docs__exports';
    const preview = document.createElement('a');
    preview.textContent = 'Read private draft / PDF';
    preview.href = workApiUrl(`/api/documents/${encodeURIComponent(doc.id)}/preview`);
    preview.target = '_blank'; preview.rel = 'noreferrer noopener';
    exports.append(preview);
    for (const format of ['txt', 'docx', 'pdf']) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'dk-button dk-button--secondary dk-button--sm';
      button.textContent = `Export ${format.toUpperCase()}`;
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const blob = await request(workApiUrl(`/api/documents/${encodeURIComponent(doc.id)}/export?format=${format}`), { responseType: 'blob' });
          const url = URL.createObjectURL(blob); const link = document.createElement('a');
          link.href = url; link.download = `${doc.title.replace(/[^a-zA-Z0-9_-]/g, '_') || 'document'}.${format}`;
          link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
          feedback.textContent = 'Exported the saved document.';
        } catch (error) { feedback.textContent = error.message || 'Could not export document.'; }
        finally { button.disabled = false; }
      });
      exports.append(button);
    }
    const reviews = document.createElement('details');
    const reviewHeading = document.createElement('summary');
    reviewHeading.textContent = 'Guest review and comments'; reviews.append(reviewHeading);
    reviews.addEventListener('toggle', () => {
      if (reviews.open && reviews.children.length === 1) {
        reviews.append(createDocumentReviewPanel({
          documentRef: document, documentId: doc.id,
          request: (path, options) => request(workApiUrl(path), options),
        }));
      }
    });
    details.append(summary, name, text, save, feedback, exports, reviews);
    return details;
  }
  async function load(openId) {
    status.textContent = 'Loading documents…';
    try {
      const result = await request(workApiUrl(`/api/documents?taskId=${encodeURIComponent(task.id)}`));
      list.replaceChildren(...result.documents.map(doc => editor(doc, doc.id === openId)));
      status.textContent = result.documents.length ? '' : 'No documents yet. Create a transcript, timecodes, summary, or note for this task.';
      // The row around this section says how many there are and opens when any exist.
      section.dataset.documentCount = String(result.documents.length);
      section.onDocumentsLoaded?.(result.documents.length);
    } catch (error) { status.textContent = error.message || 'Could not load documents.'; }
  }
  const refresh = document.createElement('button'); refresh.type = 'button'; refresh.className = 'dk-button dk-button--secondary'; refresh.textContent = 'Refresh documents';
  refresh.addEventListener('click', () => { void load(); });
  actions.append(refresh);
  section.append(form, status, list);
  void load();
  return section;
}
