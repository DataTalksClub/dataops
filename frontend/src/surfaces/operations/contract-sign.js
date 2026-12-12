/**
 * Standalone signing page for every e-sign document: sponsorship agreements
 * (sponsor and DataTalks.Club counter-signer), student agreements and any
 * other PDF sent with `dataops esign request`. Reached through the emailed
 * unique expiring link (/contracts/:id?token=...). No portal session: the
 * token is the credential and the backend rate-limits failed attempts. Every
 * shown detail comes from the token-gated GET .../signing response; a block
 * whose data does not exist for the document is left out, never filled with
 * placeholder text. Layout: docs/contract-sign-page-design.md.
 */
import { escapeHtml } from "../../core/html.js";

const CONTACT_EMAIL = 'alexey@datatalks.club';
const ELLIPSIS = String.fromCharCode(8230);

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
  const options = {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Berlin',
    timeZoneName: 'short',
  };
  return new Intl.DateTimeFormat('en-GB', options).format(new Date(ms));
};

const listNames = (names) => (names.length <= 1
  ? (names[0] || '')
  : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);

const mailto = '<a href="mailto:' + CONTACT_EMAIL + '">' + CONTACT_EMAIL + '</a>';

/** Document type label shown above the title. */
function documentKind(contract) {
  if (!contract.document) return 'Sponsorship agreement';
  return contract.recordKind === 'tuition-agreement' ? 'Student agreement' : 'Agreement';
}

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
    return '<blockquote class="contract-sign__prose-note"><p>' + escapeHtml(block.text || '') + '</p></blockquote>';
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
      + block.rows.map((row) => '<dt>' + escapeHtml(row[0] || '') + '</dt><dd>' + escapeHtml(row[1] || '') + '</dd>').join('')
      + '</dl>';
  }
  if (block.type === 'table' && Array.isArray(block.headers) && Array.isArray(block.rows)) {
    const headers = block.headers;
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
    return '<p>' + escapeHtml(block.text) + '</p>';
  }
  return '';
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
  const apiBase = () => '/api/sponsor-crm/contracts/' + encodeURIComponent(contractId());
  const pdfUrl = (download) => apiBase() + '/signing?pdf=1' + (download ? '&download=1' : '') + '&token=' + encodeURIComponent(token());

  const mySigner = () => (viewer ? (contract.signers || []).find((item) => item.role === viewer.role) : null) || null;

  const intro = () => {
    const signer = mySigner();
    const name = viewer && viewer.name && !viewer.name.includes('@') ? viewer.name : '';
    const parts = [];
    if (signer && signer.signedAt) {
      parts.push((name ? 'Thank you, ' + name + '. You' : 'You') + ' signed this agreement with DataTalks.Club.');
    } else if (contract.document) {
      parts.push((name ? 'Hi ' + name + ', please' : 'Please') + ' read and sign this agreement with DataTalks.Club.');
      const option = contract.document.keyTerms && contract.document.keyTerms.option;
      if (option) parts.push('Your option: ' + option + '.');
      const already = contract.document.alreadySignedBy || [];
      if (already.length) parts.push('It is already signed by ' + listNames(already) + '.');
    } else {
      const company = contract.terms && contract.terms.company;
      const between = company ? ' between ' + company + ' and DataTalks.Club' : '';
      parts.push((name ? 'Hi ' + name + ', please' : 'Please') + ' read and sign the sponsorship agreement' + between + '.');
      const signedNames = (contract.signers || []).filter((item) => item.signedAt && item !== signer).map((item) => item.name);
      if (signedNames.length) parts.push('It is already signed by ' + listNames(signedNames) + '.');
    }
    const openForMe = signer && !signer.signedAt && contract.status !== 'signed' && contract.status !== 'declined';
    const signBy = openForMe ? longDate(signer.tokenExpiresAt) : '';
    if (signBy) parts.push('Please sign by ' + signBy + '.');
    return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
  };

  const termsCard = () => {
    const rows = keyTermRows(contract);
    const summaryUrl = contract.document && contract.document.keyTerms && contract.document.keyTerms.summaryUrl;
    if (!rows.length && !summaryUrl) return '';
    return '<section class="dk-card contract-sign__card" aria-labelledby="contract-sign-terms-title">'
      + '<h2 id="contract-sign-terms-title" class="contract-sign__card-title">Key terms</h2>'
      + (rows.length
        ? '<dl class="dk-dl contract-sign__terms">'
          + rows.map((row) => '<dt>' + escapeHtml(row[0]) + '</dt><dd>' + escapeHtml(row[1]) + '</dd>').join('')
          + '</dl>'
        : '')
      + (summaryUrl
        ? '<p><a href="' + escapeHtml(summaryUrl) + '" target="_blank" rel="noopener noreferrer">Read the plain-language summary</a></p>'
        : '')
      + '</section>';
  };

  const documentCard = () => {
    const rendered = agreementBlocks.map(renderAgreementBlock).filter(Boolean).join('');
    const done = contract.status === 'signed' || contract.status === 'declined';
    const body = rendered
      ? '<div id="contract-sign-text" class="contract-sign__prose">' + rendered + '</div>'
      : '<p class="dk-muted">This PDF has no selectable text to display inline. Download the PDF to read the full agreement'
        + (done ? '.' : ' before signing.') + '</p>';
    const heading = contract.status === 'signed' ? 'The signed agreement' : 'Read the agreement';
    const downloadLabel = contract.status === 'signed' ? 'Download signed PDF' : 'Download PDF';
    return '<section class="dk-card contract-sign__card contract-sign__document" aria-labelledby="contract-sign-doc-title">'
      + '<div class="contract-sign__doc-head">'
      + '<h2 id="contract-sign-doc-title" class="contract-sign__card-title">' + heading + '</h2>'
      + '<a id="contract-sign-download" class="dk-button dk-button--secondary dk-button--sm" href="' + escapeHtml(pdfUrl(true)) + '" download>'
      + downloadLabel + '</a>'
      + '</div>'
      + body
      + '</section>';
  };

  const nextSteps = () => {
    const extra = contract.document && contract.document.keyTerms && contract.document.keyTerms.nextSteps;
    const othersPending = (contract.signers || []).some((item) => !item.signedAt && (!viewer || item.role !== viewer.role));
    const base = othersPending
      ? 'After everyone has signed, we email you the signed copy.'
      : 'After you sign, we email you the signed copy.';
    return '<p class="contract-sign__next"><strong>What happens next:</strong> ' + escapeHtml(base + (extra ? ' ' + extra : '')) + '</p>';
  };

  /** What the page knows about the signed copy email; never claims a send that did not happen. */
  const signedCopyLine = (signer) => {
    if (signer.signedCopyEmailState === 'sent') {
      return 'Everyone has signed. We emailed you the signed copy; you can also download it here.';
    }
    if (signer.signedCopyEmailState === 'not_sent') {
      return 'Everyone has signed. We could not email you the signed copy yet and will try again.'
        + ' Please download it here; if you need it by email, write to ' + mailto + '.';
    }
    return 'Everyone has signed. You can download the signed copy here.';
  };

  const signCard = () => {
    const signer = mySigner();
    if (contract.status === 'declined' || (signer && signer.declinedAt)) {
      return '<div class="dk-callout" role="status"><div class="dk-callout__body"><p class="dk-callout__title">This agreement was declined.</p>'
        + '<p>If this was a mistake, email ' + mailto + ' and we will send a new link.</p></div></div>';
    }
    if (signer && signer.signedAt) {
      const done = contract.status === 'signed';
      return '<div class="dk-callout dk-callout--success" role="status"><div class="dk-callout__body">'
        + '<p class="dk-callout__title">You signed this agreement on ' + escapeHtml(longDate(signer.signedAt)) + '.</p>'
        + '<p>' + (done ? signedCopyLine(signer) : 'We are waiting for the other party. Once everyone has signed, we email you the signed copy.') + '</p>'
        + (done
          ? '<p class="contract-sign__callout-action"><a class="dk-button dk-button--primary" href="'
            + escapeHtml(pdfUrl(true)) + '" download>Download the signed copy</a></p>'
          : '')
        + '</div></div>';
    }
    if (contract.status === 'signed') {
      return '<div class="dk-callout dk-callout--success" role="status"><div class="dk-callout__body">'
        + '<p class="dk-callout__title">This agreement is fully signed.</p></div></div>';
    }
    if (!viewer || pendingRole !== viewer.role) {
      const first = pendingRole === 'counter' ? 'DataTalks.Club signs' : pendingRole === 'sponsor' ? 'The sponsor signs' : 'The other party signs';
      return '<div class="dk-callout" role="status"><div class="dk-callout__body"><p class="dk-callout__title">Not ready for your signature yet.</p>'
        + '<p>' + first + ' first. You will get an email when it is your turn.</p></div></div>';
    }
    const ready = form.typedName.trim() && form.consent;
    return '<section class="dk-card contract-sign__card contract-sign__sign" aria-labelledby="contract-sign-sign-title">'
      + '<h2 id="contract-sign-sign-title" class="contract-sign__card-title">Sign</h2>'
      + '<form id="contract-sign-form" class="contract-sign__form" novalidate>'
      + '<div><label class="dk-label" for="contract-sign-name">Your full name</label>'
      + '<input id="contract-sign-name" class="dk-input" name="typedName" autocomplete="name" required maxlength="200" value="'
      + escapeHtml(form.typedName) + '"></div>'
      + '<label class="dk-check contract-sign__consent"><input id="contract-sign-consent" type="checkbox" name="consent"'
      + (form.consent ? ' checked' : '') + '> <span>I have read the agreement and I agree</span></label>'
      + (actionError ? '<p class="dk-field-error" role="alert">' + escapeHtml(actionError) + '</p>' : '')
      + '<button type="submit" id="contract-sign-accept" class="dk-button dk-button--primary dk-button--lg contract-sign__primary"'
      + (ready ? '' : ' disabled') + '>Sign agreement</button>'
      + '</form>'
      + (declining
        ? '<div class="contract-sign__decline-confirm" role="group" aria-label="Confirm decline">'
          + '<p>Decline this agreement? DataTalks.Club will see that you declined.</p>'
          + '<div class="contract-sign__doc-actions">'
          + '<button type="button" id="contract-sign-decline-confirm" class="dk-button dk-button--danger">Yes, decline</button>'
          + '<button type="button" id="contract-sign-decline-cancel" class="dk-button dk-button--secondary">Keep the agreement</button>'
          + '</div></div>'
        : '<p class="contract-sign__decline"><button type="button" id="contract-sign-decline" class="contract-sign__link-button">Decline</button></p>')
      + '</section>';
  };

  const smallPrint = () => {
    const signer = mySigner();
    const sha = contract.status === 'signed' && contract.signedPdf
      ? contract.signedPdf.sha256
      : contract.document && contract.document.sha256;
    const activeLink = signer && signer.tokenExpiresAt && !signer.signedAt
      && contract.status !== 'signed' && contract.status !== 'declined';
    const expires = activeLink ? dateTime(signer.tokenExpiresAt) : '';
    return '<footer class="contract-sign__fineprint">'
      + '<p>Signing happens electronically under EU regulation 910/2014 (eIDAS) as a Simple Electronic Signature.'
      + ' Your signature is recorded with your typed name, a timestamp, IP address and browser,'
      + ' and listed on the audit page of the signed document.</p>'
      + (sha
        ? '<p>' + (contract.status === 'signed' ? 'Signed document' : 'Document')
          + ' SHA-256: <span class="dk-mono contract-sign__hash">' + escapeHtml(sha) + '</span></p>'
        : '')
      + (expires ? '<p>This link is personal and valid until ' + escapeHtml(expires) + '.</p>' : '')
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
    const signSection = signCard();
    root.innerHTML = '<header class="contract-sign__head"><p class="contract-sign__kicker">' + escapeHtml(documentKind(contract)) + '</p>'
      + '<h1 class="contract-sign__title">' + escapeHtml(title) + '</h1>' + intro() + '</header>'
      + (open ? '' : signSection)
      + termsCard()
      + documentCard()
      + (open ? signSection + nextSteps() : '')
      + '<p class="contract-sign__contact">Questions? Email ' + mailto + '.</p>'
      + smallPrint();
    bind();
  };

  const bind = () => {
    const formEl = root.querySelector('#contract-sign-form');
    if (formEl) {
      const nameEl = formEl.querySelector('#contract-sign-name');
      const consentEl = formEl.querySelector('#contract-sign-consent');
      const submit = formEl.querySelector('#contract-sign-accept');
      const sync = () => {
        form = { typedName: nameEl.value, consent: consentEl.checked };
        submit.disabled = !(form.typedName.trim() && form.consent);
      };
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
      const payload = action === 'sign'
        ? { token: token(), typedName: form.typedName.trim(), consent: true }
        : { token: token() };
      await request(apiBase() + '/' + action, { method: 'POST', body: JSON.stringify(payload) });
      declining = false;
      announce(action === 'sign' ? 'Signed. Thank you.' : 'You declined this agreement.');
      await load();
      if (typeof globalThis.scrollTo === 'function') {
        try { globalThis.scrollTo({ top: 0, behavior: 'instant' }); } catch {}
      }
    } catch (error) {
      actionError = error.message || 'Something went wrong. Try again.';
      announce(actionError);
      render();
    }
  };

  const load = async () => {
    try {
      const result = await request(apiBase() + '/signing?token=' + encodeURIComponent(token()));
      contract = result.contract;
      agreementBlocks = Array.isArray(result.agreementBlocks) ? result.agreementBlocks : [];
      viewer = result.viewer || null;
      pendingRole = result.pendingRole || null;
      setStatus('');
      render();
      return true;
    } catch (error) {
      setStatus('');
      root.innerHTML = '<header class="contract-sign__head"><h1 class="contract-sign__title">This signing link does not work</h1>'
        + '<p class="contract-sign__intro" role="alert">' + escapeHtml(error.message || 'This signing link is invalid or expired') + '.</p></header>'
        + '<p>Signing links are personal and expire. Email ' + mailto + ' and we will send you a fresh link.</p>';
      return false;
    }
  };

  return { start: () => { load(); } };
}
