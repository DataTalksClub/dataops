/**
 * Inline rendering for Markdown-template agreements on the signing page.
 * Each bracketed UI marker in the agreement source renders at its own
 * position in the document flow: an editable input while the student is
 * filling the document in, the submitted value afterwards, a blank rule at
 * an unsigned signature or date marker. There is deliberately no separate
 * details panel — the document is the form.
 */
import { escapeHtml } from '../../core/html.js';

export const markdownSignerFor = (signers, party) => (
  (signers || []).find((item) => item.order === (party === 'student' ? 0 : 1))
);

export function markdownSegmentHtml(segment, { details = {}, choices = [], editable = false, viewer = null, signers = [], longDate }) {
  if ('text' in segment) return escapeHtml(segment.text);
  if ('field' in segment) {
    const key = segment.field;
    // The payment deadline is set by the operator in the offer, not by the
    // student: it renders as plain text in the document flow in every state,
    // exactly as in the PDF, never as an input.
    if (key === 'deadline' || !editable) {
      return '<span class="contract-sign__md-value">' + escapeHtml(details[key] || '') + '</span>';
    }
    const value = key === 'email' ? viewer?.email
      : (details[key] ?? (key === 'name' && viewer?.name && !viewer.name.includes('@') ? viewer.name : ''));
    const common = ' class="contract-sign__md-input" name="' + key + '" required maxlength="160" value="' + escapeHtml(value || '') + '"';
    if (key === 'email') return '<input type="email" readonly' + common + '>';
    if (key === 'tuition') return '<input type="text" readonly' + common + '>';
    return '<input type="text"' + (key === 'name' ? ' autocomplete="name"' : key === 'address' ? ' autocomplete="street-address"' : '') + common + '>';
  }
  if ('dropdown' in segment) {
    if (!editable) {
      return '<span class="contract-sign__md-value">' + escapeHtml(details.option || '') + '</span>';
    }
    return '<select class="contract-sign__md-input" name="option" required>'
      + (choices.length === 1 ? '' : '<option value="">Choose your offer</option>')
      + choices.map(c => '<option' + (details.option === c.option ? ' selected' : '') + ' value="'
        + escapeHtml(c.option) + '">' + escapeHtml(c.option + ' · ' + c.tuition) + '</option>').join('')
      + '</select>';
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
  '<p>' + block.segments.map((segment) => markdownSegmentHtml(segment, context)).join('') + '</p>'
);

/** Wraps the rendered document in the details form (editing state): the
 * submit generates the filled PDF the student reviews before signing. */
export const markdownFormHtml = (bodyHtml) => '<form id="markdown-details" class="contract-sign__md-form">' + bodyHtml
  + '<p class="contract-sign__md-hint">Fill in the fields inside the agreement above, then generate the filled PDF to review before signing.</p>'
  + '<p role="alert" class="dk-field-error"></p>'
  + '<button class="dk-button dk-button--primary dk-button--lg" type="submit">Generate filled PDF</button></form>';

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
  if ('text' in segment) return segment.text;
  if ('field' in segment) return details[segment.field] || '';
  if ('dropdown' in segment) return details.option || '';
  const signer = markdownSignerFor(signers, segment.signature || segment.date);
  if ('signature' in segment) return signer?.signedAt ? (signer.typedName || signer.name) : '';
  return signer?.signedAt ? longDate(signer.signedAt) : '';
}
