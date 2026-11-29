// Secret viewer page (/secrets). Lists secret names; a value is fetched only
// after a passkey check with user verification, shown in the DOM for
// HIDE_AFTER seconds, then removed. Values are never logged, never put in a
// URL, and never stored outside the one revealed row.

const API = '/api/secret-viewer';

const state = {
  names: [],
  passkeys: [],
  audit: [],
  hideAfterSeconds: 30,
  open: null, // { name, timer, interval }
  busy: false,
};

const $ = (id) => document.getElementById(id);

function applyTheme() {
  let theme;
  try { theme = localStorage.getItem('dakit-theme'); } catch { theme = null; }
  document.documentElement.dataset.theme = theme === 'dark' || theme === 'light'
    ? theme
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}

function toBase64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

class RequestError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call(path, body) {
  const response = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  if (response.status === 401 && data.code === 'sso_required') {
    location.assign('/login?return_to=%2Fsecrets');
    throw new RequestError('Signing you in…', 401, 'sso_required');
  }
  if (!response.ok) throw new RequestError(data.error || 'Something went wrong. Try again.', response.status, data.code || '');
  return data;
}

function setStatus(message, tone = 'info') {
  const status = $('sv-status');
  status.replaceChildren();
  if (message) status.append(el('div', { class: `sv-message sv-message--${tone}`, text: message }));
}

// ── Passkey ceremonies ───────────────────────────────────────────────────────

function passkeysSupported() {
  return Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
}

async function enroll(code, label) {
  const { publicKey } = await call('/passkeys/options', { code });
  const credential = await navigator.credentials.create({
    publicKey: {
      ...publicKey,
      challenge: fromBase64url(publicKey.challenge),
      user: { ...publicKey.user, id: fromBase64url(publicKey.user.id) },
      excludeCredentials: publicKey.excludeCredentials.map((item) => ({ ...item, id: fromBase64url(item.id) })),
    },
  });
  if (!credential) throw new RequestError('Passkey setup was cancelled.', 0, 'cancelled');
  await call('/passkeys', {
    label,
    credential: {
      id: credential.id,
      clientDataJSON: toBase64url(credential.response.clientDataJSON),
      attestationObject: toBase64url(credential.response.attestationObject),
    },
  });
}

async function assertPasskey(name) {
  const { publicKey } = await call('/reveal/options', { name });
  const credential = await navigator.credentials.get({
    publicKey: {
      ...publicKey,
      challenge: fromBase64url(publicKey.challenge),
      allowCredentials: publicKey.allowCredentials.map((item) => ({ ...item, id: fromBase64url(item.id) })),
    },
  });
  if (!credential) throw new RequestError('Passkey check was cancelled.', 0, 'cancelled');
  return {
    id: credential.id,
    clientDataJSON: toBase64url(credential.response.clientDataJSON),
    authenticatorData: toBase64url(credential.response.authenticatorData),
    signature: toBase64url(credential.response.signature),
  };
}

// ── Reveal ───────────────────────────────────────────────────────────────────

function hideOpen() {
  if (!state.open) return;
  clearTimeout(state.open.timer);
  clearInterval(state.open.interval);
  const row = document.querySelector(`[data-secret="${CSS.escape(state.open.name)}"]`);
  if (row) {
    row.classList.remove('sv-row--open');
    row.querySelector('.sv-reveal')?.remove();
    row.querySelector('[data-action="reveal"]')?.removeAttribute('hidden');
  }
  state.open = null;
}

function showValues(name, fields) {
  hideOpen();
  const row = document.querySelector(`[data-secret="${CSS.escape(name)}"]`);
  if (!row) return;
  let remaining = state.hideAfterSeconds;
  const countdown = el('p', { class: 'sv-note', text: `Hides in ${remaining}s` });
  const panel = el('div', { class: 'sv-reveal', 'aria-label': `Value of ${name}` });
  for (const [field, value] of Object.entries(fields)) {
    const valueId = `sv-value-${field.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    const copy = el('button', { class: 'dk-button dk-button--primary dk-button--sm', type: 'button', text: 'Copy', 'aria-describedby': valueId });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Select and copy';
      }
    });
    panel.append(el('div', { class: 'sv-field' }, [
      el('span', { class: 'sv-field__label', text: field }),
      el('code', { class: 'sv-field__value', id: valueId, text: value }),
      el('div', { class: 'sv-reveal__actions' }, [copy]),
    ]));
  }
  panel.append(countdown);
  panel.append(el('div', { class: 'sv-reveal__actions' }, [
    el('button', { class: 'dk-button dk-button--secondary dk-button--sm', type: 'button', text: 'Hide now', onclick: hideOpen }),
  ]));
  row.classList.add('sv-row--open');
  row.querySelector('[data-action="reveal"]')?.setAttribute('hidden', '');
  row.append(panel);
  state.open = {
    name,
    timer: setTimeout(hideOpen, state.hideAfterSeconds * 1000),
    interval: setInterval(() => {
      remaining -= 1;
      countdown.textContent = `Hides in ${Math.max(remaining, 0)}s`;
    }, 1000),
  };
}

async function reveal(name, button) {
  if (state.busy) return;
  state.busy = true;
  button.disabled = true;
  button.textContent = 'Checking passkey…';
  setStatus('');
  try {
    const credential = await assertPasskey(name);
    const result = await call('/reveal', { name, credential });
    showValues(result.name, result.fields);
  } catch (error) {
    const message = error instanceof RequestError
      ? error.message
      : 'Your passkey did not confirm it is you, or the check was cancelled. Try again and confirm with Face ID, a fingerprint or your security key PIN.';
    setStatus(message, 'danger');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = 'Reveal';
    await refresh({ keepOpen: true });
  }
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderList() {
  const query = $('sv-filter').value.trim().toLowerCase();
  const names = state.names.filter((name) => name.includes(query));
  $('sv-count').textContent = String(state.names.length);
  const list = $('sv-list');
  const keep = state.open ? list.querySelector(`[data-secret="${CSS.escape(state.open.name)}"]`) : null;
  list.replaceChildren();
  if (names.length === 0) {
    list.append(el('li', { class: 'sv-empty', text: state.names.length ? 'No secret matches that filter.' : 'No secrets are stored yet.' }));
    return;
  }
  const canReveal = state.passkeys.length > 0 && passkeysSupported();
  for (const name of names) {
    if (keep && state.open && name === state.open.name) {
      list.append(keep);
      continue;
    }
    const button = el('button', {
      class: 'dk-button dk-button--secondary dk-button--sm',
      type: 'button',
      text: 'Reveal',
      'data-action': 'reveal',
      'aria-label': `Reveal ${name}`,
    });
    if (!canReveal) button.disabled = true;
    button.addEventListener('click', () => reveal(name, button));
    list.append(el('li', { class: 'sv-row', 'data-secret': name }, [
      el('div', { class: 'sv-row__line' }, [el('span', { class: 'sv-row__name', text: name }), button]),
    ]));
  }
}

function deviceOf(userAgent) {
  const device = /iPhone/.test(userAgent) ? 'iPhone'
    : /iPad/.test(userAgent) ? 'iPad'
      : /Android/.test(userAgent) ? 'Android'
        : /Mac OS X/.test(userAgent) ? 'Mac'
          : /Windows/.test(userAgent) ? 'Windows'
            : /Linux/.test(userAgent) ? 'Linux' : 'Unknown device';
  const browser = /EdgA?\//.test(userAgent) ? 'Edge'
    : /CriOS|Chrome\//.test(userAgent) ? 'Chrome'
      : /FxiOS|Firefox\//.test(userAgent) ? 'Firefox'
        : /Safari\//.test(userAgent) ? 'Safari' : 'browser';
  return `${device} · ${browser}`;
}

const ACTIONS = {
  reveal: 'Revealed',
  reveal_denied: 'Refused',
  passkey_added: 'Passkey added',
  enrollment_code_created: 'Setup code created',
};

function renderAudit() {
  const list = $('sv-audit-list');
  list.replaceChildren();
  if (state.audit.length === 0) {
    list.append(el('li', { class: 'sv-empty', text: 'Nothing has been revealed yet.' }));
    return;
  }
  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  for (const entry of state.audit) {
    const badge = entry.action === 'reveal' ? 'dk-badge dk-badge--success'
      : entry.action === 'reveal_denied' ? 'dk-badge dk-badge--danger' : 'dk-badge dk-badge--info';
    list.append(el('li', { class: 'sv-audit__item' }, [
      el('div', { class: 'sv-audit__what' }, [
        el('span', { class: badge, text: ACTIONS[entry.action] || entry.action }),
        entry.secretName ? el('span', { class: 'sv-audit__secret', text: entry.secretName }) : null,
        el('span', { text: `by ${entry.actorName}` }),
      ]),
      entry.reason ? el('div', { class: 'sv-audit__meta', text: entry.reason }) : null,
      el('div', {
        class: 'sv-audit__meta',
        text: [when.format(new Date(entry.at)), entry.ip, entry.userAgent && deviceOf(entry.userAgent), entry.passkeyLabel].filter(Boolean).join(' · '),
      }),
    ]));
  }
}

function renderEnroll() {
  const section = $('sv-enroll');
  const first = state.passkeys.length === 0;
  section.hidden = !first;
  section.replaceChildren();
  if (!first) return;
  if (!passkeysSupported()) {
    section.append(el('div', { class: 'sv-message sv-message--danger', text: 'This browser cannot use passkeys. Open this page in Safari or Chrome on your phone.' }));
    return;
  }
  section.append(enrollForm({
    title: 'Set up your passkey',
    text: 'Before you can reveal anything, add a passkey on this phone. You need a one-time setup code from the dataops CLI (it works once, for 15 minutes).',
  }));
}

function enrollForm({ title, text }) {
  const code = el('input', {
    class: 'dk-input', id: 'sv-code', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: '12', required: '',
  });
  const device = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android phone' : 'This device';
  const label = el('input', { class: 'dk-input', id: 'sv-label', autocomplete: 'off', maxlength: '60', value: device });
  const submit = el('button', { class: 'dk-button dk-button--primary', type: 'submit', text: 'Set up passkey' });
  const form = el('form', { class: 'sv-enroll__form' }, [
    el('div', {}, [el('label', { class: 'dk-label', for: 'sv-code', text: 'Setup code' }), code]),
    el('div', {}, [el('label', { class: 'dk-label', for: 'sv-label', text: 'Name this passkey' }), label]),
    submit,
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    setStatus('');
    try {
      await enroll(code.value, label.value);
      code.value = '';
      setStatus('Passkey added. You can reveal secrets now.', 'success');
      await refresh();
    } catch (error) {
      setStatus(error instanceof RequestError ? error.message : 'Passkey setup did not finish. Try again with a new code.', 'danger');
    } finally {
      submit.disabled = false;
    }
  });
  return el('div', { class: 'sv-enroll' }, [
    el('h2', { class: 'sv-section__title', id: 'sv-enroll-title', text: title }),
    el('p', { class: 'sv-note', text }),
    form,
  ]);
}

function renderPasskeys() {
  const section = $('sv-passkeys');
  section.replaceChildren();
  if (state.passkeys.length === 0) return;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  const details = el('details', {}, [
    el('summary', { class: 'sv-note', text: 'Add another passkey' }),
    enrollForm({ title: 'Add another passkey', text: 'Use a new one-time setup code from the dataops CLI.' }),
  ]);
  section.append(
    el('div', { class: 'sv-section__head' }, [el('h2', { class: 'sv-section__title', id: 'sv-passkeys-title', text: 'Your passkeys' })]),
    el('ul', { class: 'sv-passkey-list' }, state.passkeys.map((passkey) => el('li', {
      text: `${passkey.label} · added ${date.format(new Date(passkey.createdAt))}${passkey.lastUsedAt ? ` · last used ${date.format(new Date(passkey.lastUsedAt))}` : ''}`,
    }))),
    details,
  );
}

async function refresh({ keepOpen = false } = {}) {
  const data = await call('');
  state.names = data.secrets;
  state.passkeys = data.passkeys;
  state.audit = data.audit;
  state.hideAfterSeconds = data.hideAfterSeconds || 30;
  $('sv-identity').textContent = data.user.name;
  if (!keepOpen) hideOpen();
  renderEnroll();
  renderList();
  renderAudit();
  renderPasskeys();
}

async function start() {
  applyTheme();
  $('sv-filter').addEventListener('input', renderList);
  // A value never outlives the page being visible.
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideOpen(); });
  window.addEventListener('pagehide', hideOpen);
  try {
    await refresh();
  } catch (error) {
    $('sv-identity').textContent = '';
    setStatus(error instanceof RequestError ? error.message : 'Could not load your secrets. Reload to try again.', 'danger');
  }
  document.documentElement.dataset.pageReady = 'true';
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
