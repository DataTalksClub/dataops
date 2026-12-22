/**
 * Inline rendering for Markdown-template agreements on the signing page.
 * Each element reference of the contract definition renders at its own
 * position in the document flow: an editable input while the student is
 * filling the document in, the submitted value afterwards, a blank rule at
 * an unsigned signature or date marker. There is deliberately no separate
 * details panel — the document is the form.
 */
import { escapeHtml } from '../../core/html.js';

export const markdownSignerFor = (signers, role) => (
  (signers || []).find((item) => item.order === (role === 'signer' ? 0 : 1))
);

const itemLabel = (item) => {
  const label = typeof item.label === 'string' ? item.label : '';
  const data = Object.values(item.data || {});
  return label || [item.value, ...data].join(' · ');
};

/** The element a segment references: a declared element, or the data an
 * item of a dropdown carries (`dropdown.key`, shown as text that follows
 * the dropdown's selection). */
const elementFor = (elements, id) => (elements || []).find((item) => item.id === id);
const derivedFrom = (elements, id) => {
  const dot = id.lastIndexOf('.');
  const source = dot > 0 ? elementFor(elements, id.slice(0, dot)) : null;
  return source?.type === 'dropdown' ? { source, key: id.slice(dot + 1) } : null;
};

/** The data an item of a dropdown carries (for example a tuition) shows as
 * text that follows the dropdown's selection. */
export const syncDerivedValues = (form, elements) => form.querySelectorAll('[data-derive-from]').forEach((span) => {
  const chosen = form.querySelector('[name="' + span.dataset.deriveFrom + '"]')?.value;
  const item = elementFor(elements, span.dataset.deriveFrom)?.items?.find((entry) => entry.value === chosen);
  span.textContent = item?.data?.[span.dataset.deriveKey] || '';
});

export function markdownSegmentHtml(segment, { details = {}, elements = [], editable = false, viewer = null, signers = [], longDate }) {
  if ('text' in segment) return segment.bold ? '<strong>' + escapeHtml(segment.text) + '</strong>' : escapeHtml(segment.text);
  if ('element' in segment) {
    const id = segment.element;
    const element = elementFor(elements, id);
    const plain = (value) => '<span class="contract-sign__md-value">' + escapeHtml(value || '') + '</span>';
    if (!element) {
      const derived = derivedFrom(elements, id);
      return derived && editable
        ? '<span class="contract-sign__md-value" data-derive-from="' + escapeHtml(derived.source.id)
          + '" data-derive-key="' + escapeHtml(derived.key) + '">' + escapeHtml(details[id] || '') + '</span>'
        : plain(details[id]);
    }
    // An element the sender fills is set at issue time, not by the signer:
    // it renders as plain text in every state, exactly as in the PDF.
    if (element.filledBy === 'sender' || !editable) return plain(details[id]);
    const required = element.required === false ? '' : ' required';
    if (element.type === 'dropdown') {
      const items = element.items || [];
      return '<select class="contract-sign__md-input" name="' + escapeHtml(id) + '"' + required + '>'
        + (items.length === 1 ? '' : '<option value="">Choose</option>')
        + items.map((item) => '<option' + (details[id] === item.value ? ' selected' : '') + ' value="'
          + escapeHtml(item.value) + '">' + escapeHtml(itemLabel(item)) + '</option>').join('')
        + '</select>';
    }
    const value = id === 'email' ? viewer?.email
      : (details[id] ?? (id === 'name' && viewer?.name && !viewer.name.includes('@') ? viewer.name : ''));
    const common = ' class="contract-sign__md-input" name="' + escapeHtml(id) + '"' + required + ' maxlength="400" value="' + escapeHtml(value || '') + '"';
    if (id === 'email') return '<input type="email" readonly' + common + '>';
    return '<input type="' + (element.type === 'date' ? 'date' : 'text') + '"'
      + (id === 'name' ? ' autocomplete="name"' : /address/.test(id) ? ' autocomplete="street-address"' : '') + common + '>';
  }
  if ('signature' in segment) {
    const signer = markdownSignerFor(signers, segment.signature);
    return signer && signer.signedAt
      ? '<span class="contract-sign__md-signature">' + escapeHtml(signer.typedName || signer.name) + '</span>'
      : '<span class="contract-sign__md-blank contract-sign__md-blank--signature" aria-hidden="true"></span>';
  }
  if ('date' in segment) {
    const signer = markdownSignerFor(signers, segment.date);
    return signer && signer.signedAt
      ? '<span class="contract-sign__md-value">' + escapeHtml(longDate(signer.signedAt)) + '</span>'
      : '<span class="contract-sign__md-blank contract-sign__md-blank--date" aria-hidden="true"></span>';
  }
  return '';
}

export const markdownBlockHtml = (block, context) => (
  '<p' + (block.type === 'li' ? ' class="contract-sign__md-li"' : '') + '>' + (block.type === 'li' ? escapeHtml(block.marker) : '')
  + block.segments.map((segment) => markdownSegmentHtml(segment, context)).join('') + '</p>'
);

/** A table row of the agreement: its cells side by side (German left,
 * English right for a bilingual template), each cell rendered by `renderBlock`. */
export const markdownRowHtml = (row, renderBlock) => '<div class="contract-sign__md-row">'
  + row.cells.map((cell) => '<div class="contract-sign__md-cell">' + cell.map(renderBlock).join('') + '</div>').join('')
  + '</div>';

/** Wraps the rendered document in the details form (editing state). The
 * form's own submit generates the filled PDF as a preview; signing uses
 * ensureMarkdownReview and does not need the preview step. */
export const markdownFormHtml = (bodyHtml) => '<form id="markdown-details" class="contract-sign__md-form">' + bodyHtml
  + '<p class="contract-sign__md-hint">Fill in the fields inside the agreement above, then sign in the signature section below. '
  + 'Generating the filled PDF only previews the document; it is not needed to sign.</p>'
  + '<p role="alert" class="dk-field-error"></p>'
  + '<button class="dk-button dk-button--primary dk-button--lg" type="submit">Generate filled PDF</button></form>';

/** Signing from the fill state: the signature block stands under the
 * document while the student is still filling it in, so a sign request
 * first saves the document form's current values through the
 * markdown-details endpoint and only then signs against the review hash
 * they produced. The filled-PDF button stays a preview. Resolves false
 * when the details do not save (the error is shown in the document form)
 * and signing must not proceed. */
export async function ensureMarkdownReview({ post, token, root, markdown }) {
  if (!markdown || markdown.hash) return true;
  const form = root.querySelector('#markdown-details');
  if (!form) return true;
  try {
    const values = Object.fromEntries(new FormData(form));
    const saved = await post('markdown-details', { token: token(), details: values });
    markdown.details = values;
    markdown.hash = saved.sha256;
    return true;
  } catch (error) {
    const alert = form.querySelector('[role=alert]');
    if (alert) alert.textContent = error.message || 'Please check your details and try again.';
    return false;
  }
}

/** Actions shown under the document once the filled PDF exists. */
export const markdownReviewActionsHtml = (pdfHref) => '<div class="contract-sign__doc-actions">'
  + '<a id="open-filled-pdf" class="dk-button dk-button--secondary" target="_blank" rel="noopener noreferrer" href="'
  + escapeHtml(pdfHref) + '">Open filled PDF</a>'
  + '<a class="dk-button dk-button--primary" href="#contract-sign-sign-title">Go to signature</a>'
  + '<button type="button" class="dk-button dk-button--secondary" id="edit-details">Edit details</button></div>';

/** Converts one extracted agreement block back to Markdown source text. */
export function markdownBlock(block) {
  const row = cells => '| ' + cells.map(value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ')).join(' | ') + ' |';
  switch (block.type) {
    case 'h3': return '## ' + block.text;
    case 'h4': return '### ' + block.text;
    case 'p': return block.text;
    case 'blockquote': return '> ' + block.text.replaceAll('\n', '\n> ');
    case 'ul': return block.items.map(item => '- ' + item).join('\n');
    case 'ol': return block.items.map((item, index) => (index + 1) + '. ' + item).join('\n');
    case 'dl': return block.rows.map(([key, value]) => '- **' + key + '**: ' + value).join('\n');
    case 'table': return [row(block.headers), row(block.headers.map(() => '---')), ...block.rows.map(row)].join('\n');
    default: return '';
  }
}

/** Plain-text substitution of one segment, for the Download Markdown copy. */
export function markdownSegmentText(segment, { details = {}, signers = [], longDate }) {
  if ('text' in segment) return segment.bold ? '**' + segment.text + '**' : segment.text;
  if ('element' in segment) return details[segment.element] || '';
  const signer = markdownSignerFor(signers, segment.signature || segment.date);
  if ('signature' in segment) return signer?.signedAt ? (signer.typedName || signer.name) : '';
  return signer?.signedAt ? longDate(signer.signedAt) : '';
}

/** Markdown text of one agreement block; with a `context` (a Markdown-template
 * document) fields and dates are substituted and a row's cells follow each
 * other, separated by a rule. */
export function markdownBlockText(block, context) {
  if (context && block.type === 'row') {
    return block.cells.map((cell) => cell.map((item) => markdownBlockText(item, context)).filter(Boolean).join('\n\n')).join('\n\n---\n\n');
  }
  if (context && Array.isArray(block.segments)) {
    return markdownBlock({ type: 'p', text: (block.marker || '') + block.segments.map((segment) => markdownSegmentText(segment, context)).join('') });
  }
  return markdownBlock(block);
}
