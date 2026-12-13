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

const listNames = (names) => (names.length <= 1
  ? (names[0] || '')
  : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);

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
  const apiBase = () => '/api/sponsor-crm/contracts/' + encodeURIComponent(contractId());
  const pdfUrl = (download) => (
    apiBase() + '/signing?pdf=1' + (download ? '&download=1' : '') + '&token=' + encodeURIComponent(token())
  );

  const mySigner = () => (
    viewer ? (contract.signers || []).find((item) => item.role === viewer.role) : null
  ) || null;

  const intro = () => {
    const signer = mySigner();
    const name = viewer && viewer.name && !viewer.name.includes('@') ? viewer.name : '';
    const greeting = name ? 'Hi ' + name + ', ' : '';
    const parts = [];
    if (signer && signer.signedAt) {
      parts.push((name ? 'Thank you, ' + name + '. You' : 'You') + ' signed this agreement with DataTalks.Club.');
      return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
    }
    if (contract.status === 'declined' || (signer && signer.declinedAt)) {
      parts.push('This agreement from DataTalks.Club is closed and has not been signed.');
      return '<p class="contract-sign__intro">' + escapeHtml(parts.join(' ')) + '</p>';
    }
    if (contract.document) {
      parts.push(greeting + 'DataTalks.Club sent you this agreement to review and sign.');
      const already = contract.document.alreadySignedBy || [];
      if (already.length) parts.push('It is already signed by ' + listNames(already) + '.');
    } else {
      const company = contract.terms && contract.terms.company;
      const between = company ? ' between ' + company + ' and DataTalks.Club' : '';
      parts.push(greeting + 'DataTalks.Club sent you the sponsorship agreement' + between + ' to review and sign.');
      const signedNames = (contract.signers || [])
        .filter((item) => item.signedAt && item !== signer)
        .map((item) => item.name);
      if (signedNames.length) parts.push('It is already signed by ' + listNames(signedNames) + '.');
    }
    const openForMe = signer && !signer.signedAt
      && contract.status !== 'signed' && contract.status !== 'declined'
      && Boolean(viewer && pendingRole === viewer.role);
    if (openForMe) {
      parts.push('Signing at the end confirms you agree to these terms.');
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

  const documentSection = () => {
    const rendered = agreementBlocks.map(renderAgreementBlock).filter(Boolean).join('');
    const done = contract.status === 'signed' || contract.status === 'declined';
    const body = rendered
      ? '<div id="contract-sign-text" class="contract-sign__prose">' + rendered + '</div>'
      : '<p class="dk-muted">This PDF has no selectable text to display inline.'
        + ' Download the PDF to read the full agreement' + (done ? '.' : ' before signing.') + '</p>';
    const heading = contract.status === 'signed' ? 'Signed agreement' : 'Agreement';
    const downloadLabel = contract.status === 'signed' ? 'Download signed PDF' : 'Download PDF';
    return '<section class="contract-sign__document" aria-labelledby="contract-sign-doc-title">'
      + '<div class="contract-sign__doc-head">'
      + '<h2 id="contract-sign-doc-title" class="contract-sign__doc-title">' + heading + '</h2>'
      + '<a id="contract-sign-download" class="dk-button dk-button--secondary dk-button--sm" href="'
      + escapeHtml(pdfUrl(true)) + '" download>' + downloadLabel + '</a>'
      + '</div>'
      + body
      + '</section>';
  };

  const nextStepsLine = () => {
    const extra = contract.document && contract.document.keyTerms && contract.document.keyTerms.nextSteps;
    const othersPending = (contract.signers || []).some(
      (item) => !item.signedAt && (!viewer || item.role !== viewer.role),
    );
    const base = othersPending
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
      const waitingCopy = 'We are waiting for the other party to sign.'
        + ' Once everyone has signed, we will email you the signed PDF copy.';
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
      const first = pendingRole === 'counter'
        ? 'DataTalks.Club signs'
        : pendingRole === 'sponsor' ? 'The sponsor signs' : 'The other party signs';
      return '<section class="dk-card dk-card--muted contract-sign__state" role="status">'
        + '<h2 class="contract-sign__card-title">Not ready for your signature yet</h2>'
        + '<p>' + first + ' first. You will receive an email as soon as it is your turn.</p></section>';
    }
    return '';
  };

  const signBlock = () => {
    const ready = form.typedName.trim() && form.consent;
    return '<section class="dk-card dk-card--muted contract-sign__sign" aria-labelledby="contract-sign-sign-title">'
      + '<div class="contract-sign__sign-head">'
      + '<h2 id="contract-sign-sign-title" class="contract-sign__sign-title">Sign this agreement</h2>'
      + '<p class="contract-sign__sign-sub dk-muted">Type your full legal name and confirm below to sign.</p>'
      + '</div>'
      + '<form id="contract-sign-form" class="contract-sign__form" novalidate>'
      + '<div class="contract-sign__field">'
      + '<label class="dk-label contract-sign__label" for="contract-sign-name">Your full name</label>'
      + '<input id="contract-sign-name" class="dk-input contract-sign__input" name="typedName"'
      + ' autocomplete="name" placeholder="Full name" required maxlength="200" value="'
      + escapeHtml(form.typedName) + '"></div>'
      + '<label class="dk-check contract-sign__consent">'
      + '<input id="contract-sign-consent" type="checkbox" name="consent"' + (form.consent ? ' checked' : '') + '>'
      + '<span>I have read the agreement and I agree to its terms</span></label>'
      + (actionError ? '<p class="dk-field-error" role="alert">' + escapeHtml(actionError) + '</p>' : '')
      + '<button type="submit" id="contract-sign-accept"'
      + ' class="dk-button dk-button--primary dk-button--lg contract-sign__primary"'
      + (ready ? '' : ' disabled') + '>Sign agreement</button>'
      + '</form>'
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
      : contract.document && contract.document.sha256;
    const activeLink = signer && signer.tokenExpiresAt && !signer.signedAt
      && contract.status !== 'signed' && contract.status !== 'declined';
    const expires = activeLink ? dateTime(signer.tokenExpiresAt) : '';
    return '<footer class="contract-sign__fineprint">'
      + '<p>Electronic signature under EU regulation 910/2014 (eIDAS, Simple Electronic Signature).'
      + ' Your signature records your typed full name, timestamp, IP address and browser'
      + ' on the audit page of the signed PDF.</p>'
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
      + '</header>'
      + (open ? '' : stateBanner())
      + termsCard()
      + documentSection()
      + (open
        ? signBlock()
        : '<p class="contract-sign__contact">Questions? Email ' + mailto + '.</p>')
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
      actionError = error.message || 'Could not complete that action. Please try again.';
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
      const friendly = friendlyLinkError(error);
      root.innerHTML = '<header class="contract-sign__head">'
        + '<h1 class="contract-sign__title">' + escapeHtml(friendly.title) + '</h1>'
        + '<p class="contract-sign__intro" role="alert">' + escapeHtml(friendly.body) + '</p>'
        + '</header>'
        + '<section class="dk-card dk-card--muted contract-sign__state">'
        + '<p>Need a fresh signing link? Email ' + mailto + ' and we will send you a new one.</p>'
        + '</section>';
      return false;
    }
  };

  return { start: () => { load(); } };
}
