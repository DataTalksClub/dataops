/**
 * Standalone light document signing page for every e-sign agreement:
 * sponsorship agreements, student agreements and any PDF sent with
 * `dataops esign request`. Reached through the emailed unique expiring link
 * (/contracts/:id?token=...). No portal session: the token is the credential
 * and the backend rate-limits failed attempts. Every shown detail comes from
 * the token-gated GET .../signing response; a block whose data does not exist
 * for the document is omitted, never filled with placeholder text.
 * Layout: docs/contract-sign-page-design.md.
 */
import { escapeHtml } from '../../core/html.js';
import {
  ensureMarkdownReview, markdownBlock, markdownBlockHtml, markdownBlockText, markdownFormHtml,
  markdownReviewActionsHtml, markdownRowHtml, markdownSegmentText,
} from './contract-sign-markdown.js';

const CONTACT_EMAIL = 'alexey@datatalks.club';
const ELLIPSIS = String.fromCharCode(8230);
const CLAUSE_NUM_RE = /^(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?\.)\s+([\s\S]+)$/;

const longDate = (iso) => {
  const ms = Date.parse(iso || '');
  if (Number.isNaN(ms)) return '';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Berlin',
  }).format(new Date(ms));
};

const dateTime = (iso) => {
  const ms = Date.parse(iso || '');
  if (Number.isNaN(ms)) return '';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Berlin',
    timeZoneName: 'short',
  }).format(new Date(ms));
};

const mailto = '<a href="mailto:' + CONTACT_EMAIL + '">' + CONTACT_EMAIL + '</a>';

function documentTitle(contract) {
  if (contract.document) return contract.document.title;
  return contract.terms && contract.terms.company
    ? 'Sponsorship agreement with ' + contract.terms.company
    : 'Sponsorship agreement';
}

/** Key terms as [label, value] rows; empty when the document carries none. */
function keyTermRows(contract) {
  if (contract.document) {
    const terms = contract.document.keyTerms || {};
    return [
      ['Option', terms.option],
      ['Course dates', terms.courseDates],
      ['Condition', terms.condition],
    ].filter((row) => row[1]);
  }
  const terms = contract.terms;
  if (!terms) return [];
  const payerSuffix = terms.payerCountry ? ' (' + terms.payerCountry + ')' : '';
  const fee = Number.isFinite(Number(terms.priceEur))
    ? Number(terms.priceEur).toFixed(2) + ' ' + (terms.currency || 'EUR')
    : '';
  const period = terms.startDate && terms.endDate
    ? longDate(terms.startDate) + ' to ' + longDate(terms.endDate)
    : '';
  return [
    ['Sponsor', terms.company],
    ['Legal payer', terms.legalPayer ? terms.legalPayer + payerSuffix : ''],
    ['Scope', terms.scope],
    ['Fee', fee],
    ['Contract period', period],
  ].filter((row) => row[1]);
}

function renderParagraph(text) {
  const clause = text.match(CLAUSE_NUM_RE);
  if (clause) {
    return '<p><strong class="contract-sign__clause-num">'
      + escapeHtml(clause[1]) + '</strong> ' + escapeHtml(clause[2]) + '</p>';
  }
  return '<p>' + escapeHtml(text) + '</p>';
}

/** Render server-extracted agreement blocks as semantic HTML. */
function renderAgreementBlock(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'h3') {
    return '<h3 class="contract-sign__prose-h3">' + escapeHtml(block.text || '') + '</h3>';
  }
  if (block.type === 'h4') {
    return '<h4 class="contract-sign__prose-h4">' + escapeHtml(block.text || '') + '</h4>';
  }
  if (block.type === 'blockquote') {
    return '<blockquote class="contract-sign__prose-note"><p>'
      + escapeHtml(block.text || '') + '</p></blockquote>';
  }
  if (block.type === 'ul' && Array.isArray(block.items)) {
    return '<ul class="contract-sign__prose-list">'
      + block.items.map((item) => '<li>' + escapeHtml(item) + '</li>').join('')
      + '</ul>';
  }
  if (block.type === 'ol' && Array.isArray(block.items)) {
    return '<ol class="contract-sign__prose-list">'
      + block.items.map((item) => '<li>' + escapeHtml(item) + '</li>').join('')
      + '</ol>';
  }
  if (block.type === 'dl' && Array.isArray(block.rows)) {
    return '<dl class="dk-dl contract-sign__prose-dl">'
      + block.rows.map((row) => (
        '<dt>' + escapeHtml(row[0] || '') + '</dt><dd>' + escapeHtml(row[1] || '') + '</dd>'
      )).join('')
      + '</dl>';
  }
  if (block.type === 'table' && Array.isArray(block.headers) && Array.isArray(block.rows)) {
    const headers = block.headers;
    if (/^option$/i.test(headers[0]) && headers.length >= 3) {
      return '<div class="contract-options">' + block.rows.map(row =>
        '<section class="contract-option"><h4>' + escapeHtml(row[0]) + '</h4><dl>'
        + headers.slice(1).map((label, index) => '<dt>' + escapeHtml(label) + '</dt><dd>' + escapeHtml(row[index + 1] || '') + '</dd>').join('')
        + '</dl></section>').join('') + '</div>';
    }
    return '<div class="contract-sign__table-wrap"><table class="contract-sign__prose-table"><thead><tr>'
      + headers.map((header) => '<th scope="col">' + escapeHtml(header) + '</th>').join('')
      + '</tr></thead><tbody>'
      + block.rows.map((row) => '<tr>' + (Array.isArray(row) ? row : []).map((cell, index) => {
        const label = headers[index] ? ' data-label="' + escapeHtml(headers[index]) + '"' : '';
        return '<td' + label + '>' + escapeHtml(cell || '') + '</td>';
      }).join('') + '</tr>').join('')
      + '</tbody></table></div>';
  }
  if (block.type === 'p' && block.text) {
    return renderParagraph(block.text);
  }
  return '';
}

function friendlyLinkError(error) {
  if (error && error.status === 429) {
    return {
      title: 'Please wait a moment before trying again',
      body: 'Too many attempts came from this connection. Wait a minute and reload the page.',
    };
  }
  return {
    title: 'This signing link is no longer active',
    body: 'Personal signing links expire after their deadline or once replaced by a newer link.',
  };
}

export function createContractSignPage({ documentRef, request, locationRef }) {
  const status = documentRef.getElementById('contract-sign-identity');
  const root = documentRef.getElementById('contract-sign-root');
  const live = documentRef.getElementById('dk-live');
  let contract = null;
  let agreementBlocks = [];
  let viewer = null;
  let pendingRole = null;
  let declining = false;
  let actionError = '';
  let form = { typedName: '', consent: false };

  const setStatus = (text) => {
    status.textContent = text;
    status.hidden = !text;
  };
  const announce = (text) => { if (live) live.textContent = text; };
  const contractId = () => decodeURIComponent((locationRef.pathname || '').split('/').pop() || '');
  const token = () => new URLSearchParams(locationRef.search).get('token') || '';
  const apiBase = () => '/api/contracts/' + encodeURIComponent(contractId());
  const pdfUrl = (download) => (
    apiBase() + '/signing?pdf=1' + (download ? '&download=1' : '') + '&token=' + encodeURIComponent(token())
  );

  let student = null;
  let recipient = null;
  let markdown = null;
  let ownerSigns = false, ownerApproval = false;
  let signatureProfile = null, drawingSignature = false, profileError = '';
  const ownerInk = [];
  let ownerInkReady = false;
  const usingSavedSignature = () => signatureProfile && !drawingSignature;
  let editing = false;
  let phoneAvailable = false, phoneAttached = false;
  let inkHash = '';
  const recipientInk = [];
  let recipientInkReady = false;
  let stopPhonePolling = () => {};
  const post = (action, payload) => request(apiBase() + '/' + action, { method: 'POST', body: JSON.stringify(payload) });
  const detailsState = () => student || recipient || markdown;
  const review = () => detailsState()?.hash ? { reviewHash: detailsState().hash } : {};
  const field = (key, label, value, type = 'text', extra = '') =>
    '<label class="contract-sign__field"><span class="dk-label contract-sign__label">' + label + '</span>'
    + '<input class="dk-input contract-sign__input" type="' + type + '" name="' + key + '" required maxlength="160" value="'
    + escapeHtml(value || '') + '" ' + extra + '></label>';

  const studentForm = () => {
    if (!student.supported) return '<p role="alert">This PDF is missing some student fields or option terms. Please request a corrected copy from ' + mailto + '.</p>';
    if (student.hash && !editing) return '<section class="contract-sign__form"><h2 class="contract-sign__sign-title">Review your completed agreement</h2>'
      + '<p>Review the filled PDF, then continue to the signature. You can edit your details before signing.</p>'
      + '<div class="contract-sign__doc-actions">'
      + '<a id="open-filled-pdf" class="dk-button dk-button--secondary" target="_blank" rel="noopener noreferrer" href="'
      + escapeHtml(pdfUrl(false))
      + '">Open filled PDF</a>'
      + '<a class="dk-button dk-button--primary" href="#contract-sign-sign-title">Go to signature</a>'
      + '<button type="button" class="dk-button dk-button--secondary" id="edit-details">Edit details</button></div></section>';
    const d = student.details || {};
    const choices = student.choices;
    return '<form id="student-details" class="dk-card contract-sign__sign contract-sign__form">'
      + '<h2 class="contract-sign__sign-title">Student Details</h2>'
      + '<p>Fill in your details and select the option from your offer email. Tuition updates when you choose an option.</p>'
      + '<p>Generate and review the filled PDF, then confirm and sign on this page.</p>'
      + field('name', 'Full legal name', d.name || (viewer.name?.includes('@') ? '' : viewer.name), 'text', 'autocomplete="name"')
      + field('address', 'Full address', d.address, 'text', 'autocomplete="street-address"')
      + field('email', 'Email for this agreement', viewer.email, 'email', 'readonly')
      + field('project', 'Course project (working title and one-line description)', d.project)
      + '<label class="contract-sign__field"><span class="dk-label contract-sign__label">Selected option</span>'
      + '<select required name="option" class="dk-input contract-sign__input">'
      + (choices.length === 1 ? '' : '<option value="">Choose your offer</option>')
      + choices.map(c => '<option' + (d.option === c.option ? ' selected' : '') + ' value="' + escapeHtml(c.option) + '">'
        + escapeHtml(c.option + ' · ' + c.tuition) + '</option>').join('')
      + '</select></label>'
      + field('tuition', 'Upfront tuition', d.tuition || (choices.length === 1 ? choices[0].tuition : ''), 'text', 'readonly')
      + field('deadline', 'Payment deadline from your offer email', d.deadline, 'date')
      + field('company', 'Existing company (name and country, or “None”)', d.company)
      + '<p role="alert" class="dk-field-error"></p><button class="dk-button dk-button--primary dk-button--lg" type="submit">Generate filled PDF</button></form>';
  };

  const recipientForm = () => {
    const { details, hash } = recipient;
    if (hash && !editing) {
      return '<section class="dk-card contract-sign__form">'
        + '<h2 class="contract-sign__sign-title">Your details</h2>'
        + '<dl class="dk-dl"><dt>Full legal name</dt><dd>' + escapeHtml(details.name)
        + '</dd><dt>Full address</dt><dd>' + escapeHtml(details.address) + '</dd></dl>'
        + '<div class="contract-sign__doc-actions">'
        + '<a class="dk-button dk-button--primary" href="#contract-sign-doc-title">Review agreement</a>'
        + '<button type="button" class="dk-button dk-button--secondary" id="edit-details">Edit details</button>'
        + '</div></section>';
    }
    return '<form id="recipient-details" class="dk-card contract-sign__form">'
      + '<h2 class="contract-sign__sign-title">Your details</h2>'
      + '<p>Enter or confirm the information that will appear in the agreement.</p>'
      + field('name', 'Full legal name', details.name || (viewer.name?.includes('@') ? '' : viewer.name), 'text', 'autocomplete="name"')
      + '<label class="contract-sign__field"><span class="dk-label contract-sign__label">Full address</span>'
      + '<textarea class="dk-input contract-sign__input" name="address" autocomplete="street-address" required maxlength="160" rows="2">'
      + escapeHtml(details.address || '') + '</textarea></label>'
      + '<p role="alert" class="dk-field-error"></p>'
      + '<button type="submit" class="dk-button dk-button--primary dk-button--lg">Save details and review</button></form>';
  };

  const bindDetails = () => {
    root.querySelector('#edit-details')?.addEventListener('click', () => {
      editing = true;
      inkHash = '';
      recipientInk.length = 0;
      recipientInkReady = false;
      form.consent = false;
      render();
    });
    const details = root.querySelector(student ? '#student-details' : markdown ? '#markdown-details' : '#recipient-details');
    if (!details) return;
    const fields = details.elements;
    const syncTuition = () => {
      const choice = student.choices.find(c => c.option === details.querySelector('[name=option]')?.value);
      details.querySelectorAll('[name=tuition]').forEach(input => { input.value = choice?.tuition || ''; });
    };
    // The data an item of a dropdown carries (for example a tuition) shows
    // as text that follows the dropdown's selection.
    const syncDerived = () => details.querySelectorAll('[data-derive-from]').forEach((span) => {
      const element = markdown.elements.find((item) => item.id === span.dataset.deriveFrom);
      const chosen = details.querySelector('[name="' + span.dataset.deriveFrom + '"]')?.value;
      span.textContent = element?.items?.find((item) => item.value === chosen)?.data?.[span.dataset.deriveKey] || '';
    });
    if (!markdown) fields.option?.addEventListener('change', syncTuition);
    if (markdown) {
      // A field can appear twice in the document (details section and the
      // signature block); keep every copy of a field in sync while typing.
      const mirror = (event) => {
        const target = event.target;
        if (!target.name) return;
        details.querySelectorAll('[name="' + target.name + '"]').forEach(input => { if (input !== target) input.value = target.value; });
        syncDerived();
      };
      details.addEventListener('input', mirror);
      details.addEventListener('change', mirror);
    }
    details.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = details.querySelector('button[type=submit]');
      if (submit.disabled) return;
      submit.disabled = true;
      const values = Object.fromEntries(new FormData(details));
      try {
        const saved = await post(student ? 'student-details' : markdown ? 'markdown-details' : 'recipient-details', { token: token(), details: values });
        detailsState().details = values;
        detailsState().hash = saved.sha256;
        editing = false;
        form = { typedName: values.name, consent: false };
        await load();
        root.querySelector(student || markdown ? '#open-filled-pdf' : '#contract-sign-doc-title')?.focus();
      } catch (error) {
        details.querySelector('[role=alert]').textContent = error.message || 'Please check your details and try again.';
        submit.disabled = false;
      }
    });
  };

  const draw = (canvas, strokes) => {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of strokes) {
      ctx.beginPath();
      for (const [x, y] of stroke) ctx.lineTo(x, y);
      ctx.stroke();
    }
  };

  const bindDrawing = (pad, clear, onChange, strokes = []) => {
    let pointer = null, count = 0, inkLength = 0;
    for (const stroke of strokes) {
      count += stroke.length;
      for (let i = 1; i < stroke.length; i++) {
        inkLength += Math.hypot(stroke[i][0] - stroke[i - 1][0], stroke[i][1] - stroke[i - 1][1]);
      }
    }
    if (count) draw(pad, strokes);
    const add = e => {
      if (pointer !== e.pointerId || count >= 1600) return;
      const rect = pad.getBoundingClientRect();
      const stroke = strokes.at(-1);
      const previous = stroke.at(-1);
      const point = [Math.max(0, Math.min(600, Math.round(600 * (e.clientX - rect.left) / rect.width))),
        Math.max(0, Math.min(200, Math.round(200 * (e.clientY - rect.top) / rect.height)))];
      stroke.push(point);
      if (previous) inkLength += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
      count++;
      draw(pad, strokes);
      // Match the server's 15-unit minimum drawn length.
      onChange(inkLength > 15);
    };
    pad.addEventListener('pointerdown', e => {
      if (pointer !== null || strokes.length >= 64 || count >= 1600) return;
      pointer = e.pointerId;
      pad.setPointerCapture(pointer);
      strokes.push([]);
      add(e);
    });
    pad.addEventListener('pointermove', add);
    pad.addEventListener('lostpointercapture', () => { pointer = null; });
    clear.addEventListener('click', () => {
      strokes.length = 0; count = 0; inkLength = 0; pointer = null;
      draw(pad, strokes);
      onChange(false);
    });
    return strokes;
  };

  const phonePage = (credential) => {
    setStatus('');
    root.innerHTML = '<header class="contract-sign__head"><h1 class="contract-sign__title">Draw your signature</h1>'
      + '<p>Draw with your finger, a stylus or a mouse. Then return to the agreement to sign.</p></header>'
      + '<canvas id="signature-pad" class="contract-ink" width="600" height="200" aria-label="Signature drawing area"></canvas>'
      + '<div class="contract-sign__doc-actions"><button class="dk-button dk-button--secondary" id="clear-ink">Clear</button>'
      + '<button class="dk-button dk-button--primary" id="upload-ink" disabled>Attach signature</button></div><p role="status"></p>';
    const pad = root.querySelector('#signature-pad');
    const upload = root.querySelector('#upload-ink');
    const strokes = bindDrawing(pad, root.querySelector('#clear-ink'), ready => { upload.disabled = !ready; });
    upload.addEventListener('click', async () => {
      upload.disabled = true;
      try {
        await post('phone-upload', { token: credential, ink: strokes });
        root.innerHTML = '<h1 class="contract-sign__title">Signature attached</h1>'
          + '<p role="status">Return to the agreement to review and submit your signature.</p>';
      } catch (error) {
        root.querySelector('[role=status]').textContent = error.message || 'Please request another QR code.';
        upload.disabled = false;
      }
    });
  };

  const phoneControls = () => '<div class="contract-sign__field" id="phone-controls">'
    + '<p>Open the signature pad on your phone. Return here to review and sign.</p>'
    + '<div class="contract-sign__doc-actions"><button type="button" class="dk-button dk-button--secondary" id="show-qr">Show QR code</button>'
    + (phoneAvailable ? '<button type="button" class="dk-button dk-button--secondary" id="email-phone">Email me a phone link</button>' : '')
    + '</div><div id="phone-transfer" role="status"></div></div>';

  const bindPhone = (sync) => {
    const transfer = root.querySelector('#phone-transfer');
    if (!transfer) return;
    let timer, pending = false, inFlight = false, generation = 0, startedAt = 0;
    const stop = () => {
      pending = false;
      generation++;
      clearTimeout(timer);
    };
    const poll = async () => {
      clearTimeout(timer);
      if (!pending || inFlight || !transfer.isConnected) return;
      inFlight = true;
      const attempt = generation;
      try {
        const response = await post('phone-status', { token: token() });
        if (attempt !== generation || !transfer.isConnected) return;
        if (response.ink) {
          stop();
          inkHash = response.inkHash;
          transfer.innerHTML = '<canvas width="600" height="200" class="contract-ink" aria-label="Attached signature"></canvas>'
            + '<p>Signature attached. Check it before signing.</p><button type="button" class="contract-sign__link-button">'
            + (ownerSigns ? 'Remove attached signature' : 'Use typed name only') + '</button>';
          draw(transfer.querySelector('canvas'), response.ink);
          transfer.querySelector('button').onclick = () => {
            phoneAttached = false;
            inkHash = '';
            transfer.textContent = ownerSigns ? 'Attached signature removed.' : 'Only your typed name will be used.';
            sync();
          };
          sync();
          return;
        }
        if (response.expired) {
          stop();
          transfer.textContent = 'This code expired. Request a new one.';
        }
      } catch {
        if (pending && Date.now() - startedAt >= 600_000) {
          stop();
          transfer.textContent = 'Could not check the signature. Request a new code.';
        }
      } finally {
        inFlight = false;
        if (pending && transfer.isConnected) {
          const interval = Date.now() - startedAt < 60_000 ? 1000 : 3000;
          timer = setTimeout(poll, interval);
        }
      }
    };
    const checkNow = () => {
      if (!documentRef.hidden) poll();
    };
    documentRef.addEventListener?.('visibilitychange', checkNow);
    documentRef.defaultView?.addEventListener('focus', checkNow);
    stopPhonePolling = () => {
      stop();
      documentRef.removeEventListener?.('visibilitychange', checkNow);
      documentRef.defaultView?.removeEventListener('focus', checkNow);
    };
    const start = () => {
      startedAt = Date.now();
      pending = true;
      poll();
    };
    const begin = async emailLink => {
      stop();
      inkHash = '';
      sync();
      const buttons = root.querySelectorAll('#phone-controls button');
      buttons.forEach(b => { b.disabled = true; });
      transfer.textContent = 'Creating your private link…';
      try {
        const result = await post('phone-link', { token: token(), emailLink, ...review() });
        if (!transfer.isConnected) return;
        transfer.innerHTML = '<img width="220" height="220" alt="Scan to open the signature pad" src="' + escapeHtml(result.qr) + '">'
          + '<p>' + (result.mailed ? 'Check your email or scan this code. '
            : emailLink ? 'The email could not be sent. Scan this code instead. ' : 'Scan this code with your phone camera. ')
          + 'The link works once for 10 minutes.</p>';
        start();
      } catch (error) { transfer.textContent = error.message || 'Could not create a phone link.'; }
      finally { buttons.forEach(b => { b.disabled = false; }); }
    };
    root.querySelector('#show-qr')?.addEventListener('click', () => begin(false));
    root.querySelector('#email-phone')?.addEventListener('click', () => begin(true));
    if (inkHash || phoneAttached) start();
  };

  const profileRequest = (method, body) => request('/api/contracts/signature-profile', {
    method, ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const approvalProfile = () => {
    if (profileError) return '<p role="status">' + escapeHtml(profileError) + '</p>';
    if (usingSavedSignature()) return '<div class="contract-sign__form" id="approval-profile">'
      + '<p>Saved signature</p><canvas class="contract-ink" width="600" height="200" aria-label="Your saved signature"></canvas>'
      + '<div class="contract-sign__doc-actions"><button type="button" class="dk-button dk-button--secondary" id="replace-profile">Draw a new signature</button>'
      + '<button type="button" class="contract-sign__link-button" id="remove-profile">Remove saved signature</button></div>'
      + '<p role="status"></p></div>';
    return '<div class="contract-sign__form" id="approval-profile"><p>Draw your signature below. You can save it for future agreements if you want.</p>'
      + '<canvas class="contract-ink" width="600" height="200" aria-label="Draw your signature"></canvas>'
      + '<div class="contract-sign__doc-actions"><button type="button" class="dk-button dk-button--secondary" id="clear-profile">Clear</button>'
      + '<button type="button" class="dk-button dk-button--secondary" id="save-profile"'
      + (ownerInkReady ? '' : ' disabled') + '>Save for future agreements</button>'
      + (signatureProfile ? '<button type="button" class="contract-sign__link-button" id="use-saved-profile">Use saved signature</button>' : '')
      + '</div>'
      + '<p role="status"></p></div>';
  };

  const bindProfile = (sync) => {
    const section = root.querySelector('#approval-profile');
    if (!section) return;
    const canvas = section.querySelector('canvas');
    const save = section.querySelector('#save-profile');
    const update = async (button, method, body) => {
      button.disabled = true;
      try {
        const response = await profileRequest(method, body);
        signatureProfile = method === 'DELETE' ? null : { rev: response.revision, ink: body.ink };
        drawingSignature = false;
        ownerInk.length = 0;
        ownerInkReady = false;
        form.consent = false;
        render();
      } catch (error) {
        section.querySelector('[role=status]').textContent = error.message || 'Could not update your saved signature.';
        button.disabled = false;
      }
    };
    if (save) {
      bindDrawing(canvas, section.querySelector('#clear-profile'), ready => {
        ownerInkReady = ready;
        save.disabled = !ready;
        sync();
      }, ownerInk);
      save.addEventListener('click', () => update(save, 'PUT', { ink: ownerInk.slice() }));
      section.querySelector('#use-saved-profile')?.addEventListener('click', () => {
        drawingSignature = false;
        form.consent = false;
        render();
      });
    } else {
      draw(canvas, signatureProfile.ink);
      section.querySelector('#replace-profile').addEventListener('click', () => {
        drawingSignature = true;
        form.consent = false;
        render();
      });
      const remove = section.querySelector('#remove-profile');
      remove.addEventListener('click', () => update(remove, 'DELETE'));
    }
  };

  const readyToSign = () => form.typedName.trim() && form.consent
    && (!ownerApproval || (!profileError && (usingSavedSignature() || ownerInkReady)))
    && (!ownerSigns || ownerApproval || recipientInkReady || Boolean(inkHash));

  const mySigner = () => (
    viewer ? (contract.signers || []).find((item) => item.role === viewer.role) : null
  ) || null;

  const intro = () => {
    const signer = mySigner();
    const name = viewer && viewer.name && !viewer.name.includes('@') ? viewer.name : '';
    const greeting = name ? 'Hi ' + name + ', ' : '';
    const parts = [];
    if (signer && signer.signedAt) {
      parts.push('You signed this agreement.');
      return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
    }
    if (contract.status === 'declined' || (signer && signer.declinedAt)) {
      parts.push('Signing is closed.');
      return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
    }
    if (contract.document) {
      if (ownerApproval) {
        const firstSigner = contract.signers[0];
        parts.push(firstSigner.signedAt ? firstSigner.name + ' has signed. Review the agreement before signing.'
          : 'You can sign after ' + firstSigner.name + ' signs.');
      } else {
        parts.push((greeting ? greeting + 'please' : 'Please') + ' review and sign the agreement from DataTalks.Club.');
        if (ownerSigns) {
          const countersigner = contract.templateId && contract.signers.find(item => item.order === 1);
          parts.push(countersigner ? countersigner.name + ' will sign after you.' : 'The client will sign after you.');
        }
      }
    } else {
      const company = contract.terms && contract.terms.company;
      const between = company ? ' between ' + company + ' and DataTalks.Club' : '';
      parts.push(greeting + 'DataTalks.Club sent you the sponsorship agreement' + between + ' to review and sign.');
    }
    const openForMe = signer && !signer.signedAt
      && contract.status !== 'signed' && contract.status !== 'declined'
      && Boolean(viewer && pendingRole === viewer.role);
    if (openForMe) {
      const signBy = longDate(signer.tokenExpiresAt);
      if (signBy) parts.push('Please sign by ' + signBy + '.');
    }
    return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
  };

  const termsCard = () => {
    const rows = keyTermRows(contract);
    const summaryUrl = contract.document && contract.document.keyTerms && contract.document.keyTerms.summaryUrl;
    if (!rows.length && !summaryUrl) return '';
    return '<section class="dk-card dk-card--muted contract-sign__terms-card" aria-labelledby="contract-sign-terms-title">'
      + '<h2 id="contract-sign-terms-title" class="contract-sign__card-title">Key terms</h2>'
      + (rows.length
        ? '<dl class="dk-dl contract-sign__terms">'
          + rows.map((row) => '<dt>' + escapeHtml(row[0]) + '</dt><dd>' + escapeHtml(row[1]) + '</dd>').join('')
          + '</dl>'
        : '')
      + (summaryUrl
        ? '<p class="contract-sign__summary-link"><a href="' + escapeHtml(summaryUrl)
          + '" target="_blank" rel="noopener noreferrer">Read the plain-language summary</a></p>'
        : '')
      + '</section>';
  };

  const downloadMenu = () => {
    const pdf = contract.status !== 'signed' && !student?.supported;
    if (!pdf && !agreementBlocks.length) return '';
    return '<details class="contract-sign__downloads"><summary>Download</summary>'
      + '<div class="contract-sign__download-links">'
      + (pdf ? '<a id="contract-sign-download" href="' + escapeHtml(pdfUrl(true)) + '" download>Download PDF</a>' : '')
      + (agreementBlocks.length ? '<button id="contract-sign-markdown" type="button" class="contract-sign__link-button">Download Markdown</button>' : '')
      + '</div></details>';
  };

  /** Markdown-template documents carry their fields inside the agreement text
   * (see contract-sign-markdown.js): editable inputs while the student fills
   * the document in, the submitted values afterwards — no separate panel. */
  const markdownEditable = () => Boolean(markdown && viewer && pendingRole === viewer.role
    && contract.status !== 'signed' && contract.status !== 'declined'
    && !(contract.signers || []).some((item) => item.signedAt) && (!markdown.hash || editing));
  const markdownContext = () => ({ details: markdown.details || {}, elements: markdown.elements || [],
    editable: markdownEditable(), viewer, signers: contract.signers || [], longDate });
  const renderMarkdownBlock = (block) => markdownBlockHtml(block, markdownContext());

  const renderDocumentBlock = (block, index) => {
    if (markdown && block.type === 'row') return markdownRowHtml(block, (cellBlock) => renderDocumentBlock(cellBlock, -1));
    if (markdown && Array.isArray(block.segments)) return renderMarkdownBlock(block);
    if (recipient && typeof block.text === 'string') {
      if (index === 0 && block.type === 'h3' && block.text === documentTitle(contract)) return '';
      if (/^(Full legal name|Full address|Signature|Date)$/i.test(block.text.trim())) return '';
      if (/^Signatures$/i.test(block.text.trim()) && block.type.startsWith('h') && recipient.hash && !editing
        && contract.status !== 'signed' && pendingRole === viewer?.role) {
        return renderAgreementBlock(block) + '<p><a href="#contract-sign-sign-title">Go to signature</a></p>';
      }
    }
    return renderAgreementBlock(block);
  };

  const documentSection = () => {
    const rendered = agreementBlocks.map(renderDocumentBlock).filter(Boolean).join('');
    const done = contract.status === 'signed' || contract.status === 'declined';
    let body = rendered
      ? '<div id="contract-sign-text" class="contract-sign__prose">' + rendered + '</div>'
      : '<p class="dk-muted">This PDF has no selectable text to display inline.'
        + ' Download the PDF to read the full agreement' + (done ? '.' : ' before signing.') + '</p>';
    if (markdown && rendered && markdownEditable()) {
      body = markdownFormHtml(body);
    } else if (markdown && rendered && markdown.hash && !editing && viewer && pendingRole === viewer.role && !mySigner()?.signedAt) {
      body += markdownReviewActionsHtml(pdfUrl(false));
    }
    const heading = contract.status === 'signed' ? 'Signed agreement' : 'Agreement';
    return '<section class="contract-sign__document" aria-labelledby="contract-sign-doc-title">'
      + '<div class="contract-sign__doc-head">'
      + '<h2 id="contract-sign-doc-title" class="contract-sign__doc-title"' + (recipient ? ' tabindex="-1"' : '') + '>' + heading + '</h2>'
      + '</div>' + body + '</section>';
  };

  const nextStepsLine = () => {
    const extra = contract.document && contract.document.keyTerms && contract.document.keyTerms.nextSteps;
    const othersPending = (contract.signers || []).some(
      (item) => !item.signedAt && (!viewer || item.role !== viewer.role),
    );
    const base = contract.linkOnly ? 'You can download the signed PDF here after everyone signs.' : othersPending
      ? 'After everyone has signed, we email you the signed PDF copy.'
      : 'After you sign, we email you the signed PDF copy.';
    return '<p class="contract-sign__next"><strong>What happens next:</strong> '
      + escapeHtml(base + (extra ? ' ' + extra : '')) + '</p>';
  };

  /** Honest status about the signed-copy email; never claims a send that did not happen. */
  const signedCopyLine = (signer) => {
    if (signer.signedCopyEmailState === 'sent') {
      return 'Everyone has signed. We emailed you the signed PDF copy, and you can download it below.';
    }
    if (signer.signedCopyEmailState === 'not_sent') {
      return 'Everyone has signed. We could not email you the signed copy yet and will try again.'
        + ' Please download your copy below, or write to ' + mailto + ' if you need it by email.';
    }
    return 'Everyone has signed. You can download your signed PDF copy below.';
  };

  const stateBanner = () => {
    const signer = mySigner();
    if (contract.status === 'declined' || (signer && signer.declinedAt)) {
      return '<section class="dk-card dk-card--muted contract-sign__state" role="status">'
        + '<h2 class="contract-sign__card-title">This agreement was declined</h2>'
        + '<p>If this was a mistake or something needs to be adjusted, email '
        + mailto + ' and we will send a fresh link.</p></section>';
    }
    if (signer && signer.signedAt) {
      const done = contract.status === 'signed';
      const waitingCopy = 'The other party still needs to sign. ' + (contract.linkOnly
        ? 'You can download the signed PDF here once everyone signs.'
        : 'We’ll email you the signed PDF once everyone signs.');
      return '<section class="dk-callout dk-callout--success contract-sign__state" role="status">'
        + '<div class="dk-callout__body">'
        + '<p class="dk-callout__title contract-sign__state-title">Signed on '
        + escapeHtml(longDate(signer.signedAt)) + '</p>'
        + '<p>' + (done ? signedCopyLine(signer) : waitingCopy) + '</p>'
        + (done
          ? '<p class="contract-sign__state-action">'
            + '<a id="contract-sign-download-top" class="dk-button dk-button--primary dk-button--lg"'
            + ' href="' + escapeHtml(pdfUrl(true)) + '" download>Download signed PDF</a></p>'
          : '')
        + '</div></section>';
    }
    if (contract.status === 'signed') {
      return '<section class="dk-callout dk-callout--success contract-sign__state" role="status">'
        + '<div class="dk-callout__body">'
        + '<p class="dk-callout__title contract-sign__state-title">This agreement is signed</p>'
        + '<p class="contract-sign__state-action">'
        + '<a id="contract-sign-download-top" class="dk-button dk-button--primary dk-button--lg"'
        + ' href="' + escapeHtml(pdfUrl(true)) + '" download>Download signed PDF</a></p>'
        + '</div></section>';
    }
    if (!viewer || pendingRole !== viewer.role) {
      const pendingSigner = ownerSigns && contract.signers.find(item => item.role === pendingRole);
      const first = pendingSigner ? pendingSigner.name + ' signs'
        : pendingRole === 'counter'
        ? 'DataTalks.Club signs'
        : pendingRole === 'sponsor' ? 'The sponsor signs' : 'The other party signs';
      return '<section class="dk-card dk-card--muted contract-sign__state" role="status">'
        + '<h2 class="contract-sign__card-title">Not ready for your signature yet</h2>'
        + '<p>' + escapeHtml(first) + ' first. ' + (ownerSigns && !contract.linkOnly
          ? 'We’ll email you when it’s your turn.'
          : 'Use this same link when it’s your turn.') + '</p></section>';
    }
    return '';
  };

  const signBlock = () => {
    const ready = readyToSign();
    return '<section class="dk-card dk-card--muted contract-sign__sign" aria-labelledby="contract-sign-sign-title">'
      + '<div class="contract-sign__sign-head">'
      + '<h2 id="contract-sign-sign-title" tabindex="-1" class="contract-sign__sign-title">' + (ownerApproval ? 'Approve and sign' : 'Sign this agreement') + '</h2>'
      + '<p class="contract-sign__sign-sub dk-muted">'
      + (ownerApproval ? 'Sign this version of the agreement.'
        : recipient ? 'Confirm your name and agree to the terms to sign.'
          : 'Type your full legal name and confirm below to sign.')
      + '</p>'
      + '</div>'
      + '<form id="contract-sign-form" class="contract-sign__form" novalidate>'
      + '<div class="contract-sign__field">'
      + '<label class="dk-label contract-sign__label" for="contract-sign-name">Your full name</label>'
      + '<input id="contract-sign-name" class="dk-input contract-sign__input" name="typedName"'
      + ' autocomplete="name" placeholder="Full name" required maxlength="200" value="'
      + escapeHtml(form.typedName) + '"' + (recipient && !ownerApproval ? ' readonly' : '') + '></div>'
      + (ownerApproval ? approvalProfile() : ownerSigns
        ? '<div class="contract-sign__field"><strong>Draw your signature</strong>'
          + '<p>Sign below with your finger, stylus or mouse.</p>'
          + '<canvas id="recipient-signature-pad" class="contract-ink" width="600" height="200" aria-label="Draw your signature"></canvas>'
          + '<button type="button" class="dk-button dk-button--secondary" id="clear-recipient-signature">Clear signature</button></div>'
          + '<details class="contract-sign__desktop-transfer"><summary>Sign on your phone</summary>'
          + phoneControls() + '</details>'
        : recipient ? '' : phoneControls())
      + '<label class="dk-check contract-sign__consent">'
      + '<input id="contract-sign-consent" type="checkbox" name="consent"' + (form.consent ? ' checked' : '') + '>'
      + '<span>I have read the agreement and I agree to its terms</span></label>'
      + (actionError ? '<p class="dk-field-error" role="alert">' + escapeHtml(actionError) + '</p>' : '')
      + '<button type="submit" id="contract-sign-accept"'
      + ' class="dk-button dk-button--primary dk-button--lg contract-sign__primary"'
      + (ready ? '' : ' disabled') + '>' + (ownerApproval ? 'Approve and sign' : 'Sign agreement') + '</button>'
      + '</form>'
      + (recipient && !ownerSigns ? '<details><summary>Draw a signature (optional)</summary>' + phoneControls() + '</details>' : '')
      + (declining
        ? '<div class="contract-sign__decline-confirm" role="group" aria-label="Confirm decline">'
          + '<p>Decline this agreement? DataTalks.Club will be notified that you declined.</p>'
          + '<div class="contract-sign__doc-actions">'
          + '<button type="button" id="contract-sign-decline-confirm" class="dk-button dk-button--danger">'
          + 'Yes, decline</button>'
          + '<button type="button" id="contract-sign-decline-cancel" class="dk-button dk-button--secondary">'
          + 'Keep the agreement</button>'
          + '</div></div>'
        : '<p class="contract-sign__decline">'
          + '<button type="button" id="contract-sign-decline" class="contract-sign__link-button">'
          + 'Decline this agreement</button></p>')
      + '<div class="contract-sign__sign-meta">'
      + nextStepsLine()
      + '<p class="contract-sign__contact">Questions? Email ' + mailto + '.</p>'
      + '</div>'
      + '</section>';
  };

  const smallPrint = () => {
    const signer = mySigner();
    const sha = contract.status === 'signed' && contract.signedPdf
      ? contract.signedPdf.sha256
      : detailsState()?.hash || (contract.document && contract.document.sha256);
    const activeLink = signer && signer.tokenExpiresAt && !signer.signedAt
      && contract.status !== 'signed' && contract.status !== 'declined';
    const expires = activeLink ? dateTime(signer.tokenExpiresAt) : '';
    return '<footer class="contract-sign__fineprint">'
      + '<p>Electronic signature under EU regulation 910/2014 (eIDAS, Simple Electronic Signature).'
      + ' Your signature records your typed full name, timestamp, IP address and browser'
      + ' in the signing record attached to the PDF.</p>'
      + (sha
        ? '<p>' + (contract.status === 'signed' ? 'Signed document' : 'Document')
          + ' SHA-256: <span class="dk-mono contract-sign__hash">' + escapeHtml(sha) + '</span></p>'
        : '')
      + (expires ? '<p>Personal signing link valid until ' + escapeHtml(expires) + '.</p>' : '')
      + '</footer>';
  };

  const render = () => {
    if (!contract) return;
    const title = documentTitle(contract);
    documentRef.title = title + ' · DataTalks.Club';
    const signer = mySigner();
    const open = !(signer && (signer.signedAt || signer.declinedAt))
      && contract.status !== 'signed'
      && contract.status !== 'declined'
      && Boolean(viewer && pendingRole === viewer.role);
    root.innerHTML = '<header class="contract-sign__head">'
      + '<h1 class="contract-sign__title">' + escapeHtml(title) + '</h1>'
      + intro()
      + downloadMenu()
      + (open && !student && (!recipient || (recipient.hash && !editing)) && (!markdown || (markdown.hash && !editing))
        ? '<p><a href="#contract-sign-sign-title">Go to signature</a></p>' : '')
      + '</header>'
      + (open ? '' : stateBanner())
      + termsCard()
      + (open && student ? studentForm() : '')
      + (open && recipient && !ownerApproval ? recipientForm() : '')
      + documentSection()
      + (open
        ? (detailsState() && (!detailsState().hash || editing) && !(markdown && markdownEditable()) ? '' : signBlock())
        : '<p class="contract-sign__contact">Questions? Email ' + mailto + '.</p>')
      + smallPrint();
    bind();
  };

  const bind = () => {
    stopPhonePolling();
    if (detailsState()) bindDetails();
    root.querySelector('#contract-sign-markdown')?.addEventListener('click', () => {
      const context = { details: markdown?.details || {}, signers: contract.signers || [], longDate };
      const blocks = agreementBlocks.map((block) => markdownBlockText(block, markdown ? context : null)).filter(Boolean);
      if (recipient?.hash) {
        blocks.unshift('## Recipient details\n\n- Full legal name: ' + recipient.details.name
          + '\n- Full address: ' + recipient.details.address);
      }
      const filename = (contract.document?.filename || 'agreement.pdf').replace(/\.pdf$/i, '') + '.md';
      const url = URL.createObjectURL(new Blob([blocks.join('\n\n') + '\n'], { type: 'text/markdown;charset=utf-8' }));
      const link = documentRef.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    const formEl = root.querySelector('#contract-sign-form');
    if (formEl) {
      const nameEl = formEl.querySelector('#contract-sign-name');
      const consentEl = formEl.querySelector('#contract-sign-consent');
      const submit = formEl.querySelector('#contract-sign-accept');
      const sync = () => {
        form = { typedName: nameEl.value, consent: consentEl.checked };
        submit.disabled = !readyToSign();
      };
      bindPhone(sync);
      if (ownerApproval) bindProfile(sync);
      const pad = root.querySelector('#recipient-signature-pad');
      if (pad) {
        bindDrawing(pad, root.querySelector('#clear-recipient-signature'), ready => {
          recipientInkReady = ready;
          sync();
        }, recipientInk);
      }
      nameEl.addEventListener('input', sync);
      consentEl.addEventListener('change', sync);
      formEl.addEventListener('submit', (event) => {
        event.preventDefault();
        sync();
        if (!submit.disabled) act('sign', submit);
      });
    }
    const decline = root.querySelector('#contract-sign-decline');
    if (decline) {
      decline.addEventListener('click', () => {
        declining = true;
        render();
        root.querySelector('#contract-sign-decline-confirm').focus();
      });
    }
    const cancel = root.querySelector('#contract-sign-decline-cancel');
    if (cancel) {
      cancel.addEventListener('click', () => {
        declining = false;
        render();
        root.querySelector('#contract-sign-decline').focus();
      });
    }
    const confirm = root.querySelector('#contract-sign-decline-confirm');
    if (confirm) confirm.addEventListener('click', () => { act('decline', confirm); });
  };

  const act = async (action, button) => {
    actionError = '';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    announce(action === 'sign' ? 'Signing' + ELLIPSIS : 'Declining' + ELLIPSIS);
    try {
      if (action === 'sign' && markdown && !await ensureMarkdownReview({ post, token, root, markdown })) { button.disabled = false; return; }
      const payload = action === 'sign'
        ? {
          token: token(), typedName: form.typedName.trim(), consent: true, ...review(),
          ...(ownerApproval && usingSavedSignature() ? { signatureRevision: signatureProfile.rev } : {}),
          ...(ownerApproval && !usingSavedSignature() ? { drawnInk: ownerInk } : {}),
          ...(ownerSigns && !ownerApproval && recipientInkReady ? { drawnInk: recipientInk } : {}),
          ...(inkHash && !recipientInkReady ? { usePhone: true, inkHash } : {}),
        }
        : { token: token() };
      await request(apiBase() + '/' + (ownerApproval && action === 'sign' ? 'approve' : action), { method: 'POST', body: JSON.stringify(payload) });
      declining = false;
      announce(action === 'sign' ? 'Signed. Thank you.' : 'You declined this agreement.');
      await load();
      if (typeof globalThis.scrollTo === 'function') {
        try { globalThis.scrollTo({ top: 0, behavior: 'instant' }); } catch {}
      }
    } catch (error) {
      actionError = error.message || 'Could not complete that action. Please try again.';
      announce(actionError);
      render();
    }
  };

  const load = async () => {
    try {
      const result = await request(apiBase() + '/signing?token=' + encodeURIComponent(token()));
      contract = result.contract;
      student = result.student || null;
      recipient = result.recipientDetails || null;
      markdown = result.markdown || null;
      ownerSigns = Boolean(result.ownerSigns);
      ownerApproval = Boolean(result.ownerApproval);
      const name = (ownerApproval ? result.viewer?.name : detailsState()?.details?.name) || result.viewer?.name;
      if (ownerApproval && result.pendingRole === result.viewer?.role) {
        try {
          const { signature } = await profileRequest('GET');
          signatureProfile = signature && { rev: signature.revision, ink: signature.ink };
          profileError = '';
        } catch {
          profileError = 'Sign in to your DataOps account, then reopen this approval link.';
        }
      }
      if (!form.typedName && name && !name.includes('@')) form.typedName = name;
      phoneAvailable = result.phoneAvailable;
      phoneAttached = result.phoneAttached;
      agreementBlocks = Array.isArray(result.agreementBlocks) ? result.agreementBlocks : [];
      viewer = result.viewer || null;
      pendingRole = result.pendingRole || null;
      setStatus('');
      render();
      return true;
    } catch (error) {
      setStatus('');
      const friendly = friendlyLinkError(error);
      root.innerHTML = '<header class="contract-sign__head">'
        + '<h1 class="contract-sign__title">' + escapeHtml(friendly.title) + '</h1>'
        + '<p class="contract-sign__intro" role="alert">' + escapeHtml(friendly.body) + '</p>'
        + '</header>'
        + '<section class="dk-card dk-card--muted contract-sign__state">'
        + (token() && [403, 404].includes(error.status)
          ? '<button type="button" class="dk-button dk-button--primary dk-button--lg" id="contract-sign-request-link">Request new link</button>'
            + '<p id="contract-sign-recovery" role="status">It will be sent to your email address.</p>'
          : '')
        + '<p>Need help? Email ' + mailto + '.</p>'
        + '</section>';
      const button = root.querySelector('#contract-sign-request-link');
      if (button) button.addEventListener('click', async () => {
        if (button.disabled) return;
        const message = root.querySelector('#contract-sign-recovery');
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        message.textContent = 'Requesting a new link' + ELLIPSIS;
        try {
          await request(apiBase() + '/request-link', { method: 'POST', body: JSON.stringify({ token: token() }) });
          message.textContent = 'If this link is eligible, a new link will be sent to the email address on file. Check your inbox and spam folder.';
        } catch {
          message.textContent = 'We could not submit your request. Please try again later.';
          button.disabled = false;
        } finally {
          button.setAttribute('aria-busy', 'false');
        }
      });
      return false;
    }
  };

  return { start: () => {
    const phone = new URLSearchParams((locationRef.hash || '').slice(1)).get('signature');
    if (phone) phonePage(phone);
    else load();
  } };
}
