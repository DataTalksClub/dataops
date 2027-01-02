// Secret viewer page (/secrets). Lists secret names; a value is fetched only
// after a passkey check with user verification, shown in the DOM for
// HIDE_AFTER seconds, then removed. Adding or updating a secret needs the same
// passkey check; typed values are sent once, cleared from the form when the
// save succeeds, and never come back from the server. Values are never logged,
// never put in a URL, and never stored outside the one revealed row or the
// open form.

const API = '/api/secret-viewer';

const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/** Setup codes use these characters only: no 0, O, 1 or I. */
const CODE_ALPHABET = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

const linkedSegment = /^\/secrets\/([^/]+)\/?$/.exec(location.pathname)?.[1];
const isDetail = linkedSegment !== undefined;
let linkedName = linkedSegment;
if (isDetail) {
  try { linkedName = decodeURIComponent(linkedSegment); } catch { /* Invalid encoding cannot match a stored name. */ }
}

const state = {
  secrets: [], // [{ name, fields: [fieldName] }]
  passkeys: [],
  audit: [],
  user: null,
  setupCodeCommand: '',
  hideAfterSeconds: 30,
  open: null, // { name, timer, interval }
  editor: null, // { mode: 'create' | 'update', name }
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
    location.assign(`/login?return_to=${encodeURIComponent(location.pathname)}`);
    throw new RequestError('Signing you in…', 401, 'sso_required');
  }
  if (!response.ok) throw new RequestError(data.error || 'Something went wrong. Try again.', response.status, data.code || '');
  return data;
}

function callout(message, tone) {
  return el('div', { class: `dk-callout dk-callout--${tone} sv-message--${tone}` }, [el('div', { class: 'dk-callout__body', text: message })]);
}

function setStatus(message, tone = 'info') {
  const status = $('sv-status');
  status.replaceChildren();
  if (message) status.append(callout(message, tone));
}

function copyButton(text, label) {
  const button = el('button', { class: 'dk-button dk-button--secondary dk-button--sm', type: 'button', text: 'Copy', 'data-dk-copy': '', 'aria-label': label });
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select and copy';
    }
  });
  return button;
}

// ── Passkey ceremonies ───────────────────────────────────────────────────────

function passkeysSupported() {
  return Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
}

function canUsePasskey() {
  return state.passkeys.length > 0 && passkeysSupported();
}

/** The browser's own refusal: the prompt was closed, timed out or blocked. */
function cancelledByBrowser(error) {
  return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError');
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

/** A fresh, user-verified passkey assertion for one secret and one purpose. */
async function assertPasskey(purpose, name) {
  const { publicKey } = await call(`/${purpose}/options`, { name });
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

const PASSKEY_NOT_CONFIRMED = 'Your passkey did not confirm it is you, or the check was cancelled. Try again and confirm with Face ID, a fingerprint or your security key PIN.';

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
    const credential = await assertPasskey('reveal', name);
    const result = await call('/reveal', { name, credential });
    showValues(result.name, result.fields);
  } catch (error) {
    setStatus(error instanceof RequestError ? error.message : PASSKEY_NOT_CONFIRMED, 'danger');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = 'Reveal';
    await refresh({ keepOpen: true });
  }
}

// ── Add or update ────────────────────────────────────────────────────────────

function openEditor(mode, name = '') {
  hideOpen();
  setStatus('');
  state.editor = { mode, name };
  renderEditor();
  const section = $('sv-editor');
  section.scrollIntoView({ block: 'start', behavior: 'smooth' });
  section.querySelector(mode === 'create' ? '#sv-new-name' : '.sv-field-row input[data-role="value"]')?.focus({ preventScroll: true });
}

function openLinkedEditor() {
  if (isDetail && canUsePasskey() && state.secrets.some((secret) => secret.name === linkedName)) {
    openEditor('update', linkedName);
  }
}

/** Drop the form and everything typed into it. */
function closeEditor() {
  const section = $('sv-editor');
  for (const input of section.querySelectorAll('input')) input.value = '';
  section.replaceChildren();
  section.hidden = true;
  state.editor = null;
}

function fieldError(input, message) {
  const holder = input.closest('.sv-control');
  holder.querySelector('.dk-field-error')?.remove();
  input.removeAttribute('aria-invalid');
  if (!message) return;
  const id = `${input.id}-error`;
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', id);
  holder.append(el('p', { class: 'dk-field-error', id, text: message }));
}

let fieldRowCount = 0;

function fieldRow(list, fieldName = '', kind = 'create') {
  fieldRowCount += 1;
  const n = fieldRowCount;
  const existing = kind === 'existing';
  const key = el('input', {
    class: 'dk-input sv-mono', id: `sv-key-${n}`, 'data-role': 'key', value: fieldName, placeholder: 'api_key',
    autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '64', required: '',
    ...(existing ? { readonly: '' } : {}),
  });
  const value = el('input', {
    class: 'dk-input sv-mono', id: `sv-val-${n}`, 'data-role': 'value', type: $('sv-show')?.checked ? 'text' : 'password',
    autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '4096',
    'data-1p-ignore': '', 'data-lpignore': 'true',
  });
  const row = el('li', { class: 'sv-field-row' }, [
    el('div', { class: 'sv-control' }, [el('label', { class: 'dk-label', for: key.id, text: kind === 'new' ? 'New field name' : 'Field' }), key]),
    el('div', { class: 'sv-control' }, [
      el('label', { class: 'dk-label', for: value.id, text: existing ? 'Replacement value' : kind === 'new' ? 'New field value' : 'Value' }),
      value,
    ]),
  ]);
  if (!existing) {
    row.append(el('button', {
      class: 'dk-button dk-button--secondary dk-button--sm sv-field-row__remove', type: 'button', text: 'Remove',
      'aria-label': 'Remove this field',
      onclick: () => { value.value = ''; row.remove(); syncRemoveButtons(list); },
    }));
  }
  list.append(row);
  syncRemoveButtons(list);
  return row;
}

/** The last remaining field row cannot be removed. */
function syncRemoveButtons(list) {
  const rows = list.querySelectorAll('.sv-field-row');
  for (const button of list.querySelectorAll('.sv-field-row__remove')) button.hidden = rows.length < 2;
}

function renderEditor() {
  const section = $('sv-editor');
  section.replaceChildren();
  const editor = state.editor;
  section.hidden = !editor;
  if (!editor) return;
  const creating = editor.mode === 'create';
  const existing = creating ? [] : (state.secrets.find((secret) => secret.name === editor.name)?.fields || []);

  const errors = el('div', { class: 'sv-editor__errors', role: 'alert' });
  const nameInput = creating ? el('input', {
    class: 'dk-input sv-mono', id: 'sv-new-name', placeholder: 'openai-personal', autocomplete: 'off', autocapitalize: 'none',
    spellcheck: 'false', maxlength: '64', required: '', 'aria-describedby': 'sv-new-name-hint',
  }) : null;
  const list = el('ul', { class: 'sv-field-rows' });
  const show = el('input', { type: 'checkbox', id: 'sv-show' });
  const addField = el('button', {
    class: 'dk-button dk-button--secondary dk-button--sm', type: 'button', text: 'Add field',
    onclick: () => fieldRow(list, '', creating ? 'create' : 'new').querySelector('input').focus(),
  });
  show.addEventListener('change', () => {
    for (const input of list.querySelectorAll('input[data-role="value"]')) input.type = show.checked ? 'text' : 'password';
  });
  const submit = el('button', { class: 'dk-button dk-button--primary', type: 'submit', text: 'Save with passkey' });
  const form = el('form', { class: 'sv-editor__form', novalidate: '' }, [
    nameInput ? el('div', { class: 'sv-control' }, [
      el('label', { class: 'dk-label', for: 'sv-new-name', text: 'Name' }),
      nameInput,
      el('p', { class: 'dk-hint', id: 'sv-new-name-hint', text: 'Lowercase letters, digits, dots, dashes and underscores.' }),
    ]) : null,
    el('fieldset', { class: 'sv-fieldset' }, [
      el('legend', { class: 'dk-label', text: 'Fields' }),
      creating ? null : el('p', {
        class: 'dk-hint sv-fieldset__hint',
        text: 'Use Add field to enter a new name and value. Leave replacement boxes empty to keep existing values.',
      }),
      creating ? null : addField,
      list,
      el('div', { class: 'sv-cluster' }, [
        creating ? addField : null,
        el('label', { class: 'dk-check sv-show' }, [show, el('span', { text: 'Show values' })]),
      ]),
    ]),
    errors,
    el('div', { class: 'sv-editor__actions' }, [
      submit,
      el('button', { class: 'dk-button dk-button--secondary', type: 'button', text: 'Cancel', onclick: closeEditor }),
    ]),
  ]);
  if (creating) fieldRow(list, 'api_key');
  else for (const field of existing) fieldRow(list, field, 'existing');
  if (!creating && !existing.length) fieldRow(list, '', 'new');
  syncRemoveButtons(list);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errors.replaceChildren();
    const name = creating ? nameInput.value.trim() : editor.name;
    const fields = collectFields(form, nameInput, existing);
    if (!fields) return;
    if (state.busy) return;
    state.busy = true;
    submit.disabled = true;
    submit.textContent = 'Checking passkey…';
    try {
      const credential = await assertPasskey('write', name);
      const { secret } = await call('/write', { name, mode: editor.mode, fields, credential });
      closeEditor();
      const verb = creating ? 'Added' : 'Updated';
      setStatus(`${verb} ${secret.name}: ${secret.written.join(', ')}. The value is stored encrypted and is not shown again.`, 'success');
      await refresh({ keepOpen: true });
    } catch (error) {
      errors.append(callout(error instanceof RequestError ? error.message : PASSKEY_NOT_CONFIRMED, 'danger'));
    } finally {
      state.busy = false;
      submit.disabled = false;
      submit.textContent = 'Save with passkey';
    }
  });

  section.append(el('div', { class: 'dk-card sv-editor' }, [
    el('div', { class: 'sv-editor__head' }, [
      el('h2', { class: 'sv-section__title', id: 'sv-editor-title', text: creating ? 'Add a secret' : `Update ${editor.name}` }),
      el('p', { class: 'sv-note', text: 'Saved to the same encrypted store as dataops secrets set. Values are never shown after saving.' }),
    ]),
    form,
  ]));
}

/** Read and check the form; marks the first problems and returns null. */
function collectFields(form, nameInput, existing) {
  let ok = true;
  if (nameInput) {
    const name = nameInput.value.trim();
    const taken = state.secrets.some((secret) => secret.name === name);
    const message = !name ? 'Give the secret a name.'
      : !SECRET_NAME.test(name) ? 'Use lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit.'
        : taken ? `${name} already exists. Use Update on it instead.` : '';
    fieldError(nameInput, message);
    if (message) ok = false;
  }
  const fields = Object.create(null);
  const existingNames = new Set(existing);
  const newNames = new Set();
  for (const row of form.querySelectorAll('.sv-field-row')) {
    const key = row.querySelector('input[data-role="key"]');
    const value = row.querySelector('input[data-role="value"]');
    const field = key.value.trim();
    let keyMessage = '';
    if (!field && value.value) keyMessage = 'Name this field, for example api_key.';
    else if (field && !FIELD_KEY.test(field)) keyMessage = 'Start with a letter; then letters, digits, dots, dashes or underscores.';
    else if (!key.readOnly && existingNames.has(field)) keyMessage = 'That field already exists. Enter a replacement in its existing row to update it.';
    else if (newNames.has(field)) keyMessage = 'This field is listed twice.';
    fieldError(key, keyMessage);
    const valueMessage = !nameInput && !key.readOnly && field && !value.value ? 'Enter a value for this new field.' : '';
    fieldError(value, valueMessage);
    if (keyMessage || valueMessage) { ok = false; continue; }
    if (!key.readOnly && field) newNames.add(field);
    if (!field || !value.value) continue;
    fields[field] = value.value;
  }
  if (ok && Object.keys(fields).length === 0) {
    const first = form.querySelector('.sv-field-row input[data-role="value"]');
    fieldError(first, 'Enter at least one value to save.');
    ok = false;
  }
  if (!ok) {
    form.querySelector('[aria-invalid="true"]')?.focus();
    return null;
  }
  return fields;
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderList() {
  const query = $('sv-filter').value.trim().toLowerCase();
  const secrets = state.secrets.filter((secret) => isDetail ? secret.name === linkedName : secret.name.includes(query));
  $('sv-count').textContent = String(state.secrets.length);
  const canUse = canUsePasskey();
  $('sv-add').disabled = !canUse;
  const list = $('sv-list');
  const keep = state.open ? list.querySelector(`[data-secret="${CSS.escape(state.open.name)}"]`) : null;
  list.replaceChildren();
  if (secrets.length === 0) {
    const message = isDetail ? 'Secret not found.'
      : state.secrets.length ? 'No secret matches that filter.' : 'No secrets are stored yet.';
    list.append(el('li', { class: 'sv-empty', text: message }));
    return;
  }
  for (const { name, fields } of secrets) {
    if (keep && state.open && name === state.open.name) {
      list.append(keep);
      continue;
    }
    const revealButton = el('button', {
      class: 'dk-button dk-button--secondary dk-button--sm',
      type: 'button',
      text: 'Reveal',
      'data-action': 'reveal',
      'aria-label': `Reveal ${name}`,
    });
    const updateButton = el('button', {
      class: 'dk-button dk-button--secondary dk-button--sm',
      type: 'button',
      text: 'Update',
      'data-action': 'update',
      'aria-label': `Update ${name}`,
      onclick: () => openEditor('update', name),
    });
    if (!canUse) {
      revealButton.disabled = true;
      updateButton.disabled = true;
    }
    revealButton.addEventListener('click', () => reveal(name, revealButton));
    list.append(el('li', { class: 'sv-row', 'data-secret': name }, [
      el('div', { class: 'sv-row__line' }, [
        el('div', { class: 'sv-row__text' }, [
          isDetail
            ? el('span', { class: 'sv-row__name', text: name })
            : el('a', { class: 'sv-row__name', href: `/secrets/${encodeURIComponent(name)}`, text: name }),
          fields.length ? el('span', { class: 'sv-row__fields', text: fields.join(' · ') }) : null,
        ]),
        el('div', { class: 'sv-row__actions' }, [updateButton, revealButton]),
      ]),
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
  secret_created: 'Added',
  secret_updated: 'Updated',
  write_denied: 'Save refused',
  passkey_added: 'Passkey added',
  enrollment_code_created: 'Setup code created',
};

const BADGES = {
  reveal: 'dk-badge dk-badge--success',
  secret_created: 'dk-badge dk-badge--success',
  secret_updated: 'dk-badge dk-badge--success',
  reveal_denied: 'dk-badge dk-badge--danger',
  write_denied: 'dk-badge dk-badge--danger',
};

function renderAudit() {
  const entries = isDetail ? state.audit.filter((entry) => entry.secretName === linkedName) : state.audit;
  const list = $('sv-audit-list');
  list.replaceChildren();
  if (entries.length === 0) {
    list.append(el('li', { class: 'sv-empty', text: 'Nothing has been revealed or saved yet.' }));
    return;
  }
  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  for (const entry of entries) {
    list.append(el('li', { class: 'sv-audit__item' }, [
      el('div', { class: 'sv-audit__what' }, [
        el('span', { class: BADGES[entry.action] || 'dk-badge dk-badge--info', text: ACTIONS[entry.action] || entry.action }),
        entry.secretName ? el('span', { class: 'sv-audit__secret', text: entry.secretName }) : null,
        el('span', { text: `by ${entry.actorName}` }),
      ]),
      entry.fields?.length ? el('div', { class: 'sv-audit__meta', text: `Fields: ${entry.fields.join(', ')}` }) : null,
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
    section.append(callout('This browser cannot use passkeys. Open this page in Chrome on Android or Safari on iPhone.', 'danger'));
    return;
  }
  section.append(enrollForm({
    title: 'Set up your passkey',
    text: 'Revealing or saving a secret needs a passkey on this device. Setting one up takes a minute.',
  }));
}

/** "ABCD2345" → "ABCD-2345" while typing; anything else is left for the check. */
function formatCode(raw) {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4, 8)}` : clean;
}

function codeProblem(raw) {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return 'Enter the setup code.';
  if (/[01IO]/.test(clean)) return 'Setup codes never contain 0, O, 1 or I. Check the code again.';
  if (clean.length !== 8) return `Setup codes have 8 characters, like ABCD-2345; this has ${clean.length}.`;
  return CODE_ALPHABET.test(clean) ? '' : 'Check the code again.';
}

function enrollForm({ title, text }) {
  const command = state.setupCodeCommand;
  const code = el('input', {
    class: 'dk-input dk-code-input', id: 'sv-code', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false',
    maxlength: '12', required: '', placeholder: 'ABCD-2345', inputmode: 'text', 'aria-describedby': 'sv-code-hint',
  });
  code.addEventListener('input', () => {
    const formatted = formatCode(code.value);
    if (formatted !== code.value) code.value = formatted;
    if (code.getAttribute('aria-invalid')) fieldError(code, '');
  });
  const device = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android phone' : 'This device';
  const label = el('input', { class: 'dk-input', id: 'sv-label', autocomplete: 'off', maxlength: '60', value: device });
  const submit = el('button', { class: 'dk-button dk-button--primary', type: 'submit', text: 'Set up passkey' });
  const errors = el('div', { role: 'alert' });
  const form = el('form', { class: 'sv-enroll__form', novalidate: '' }, [
    el('div', { class: 'sv-control' }, [
      el('label', { class: 'dk-label', for: 'sv-code', text: 'Setup code' }),
      code,
      el('p', { class: 'dk-hint', id: 'sv-code-hint', text: 'Works once, for 15 minutes. Capitals and the dash are filled in for you.' }),
    ]),
    el('div', { class: 'sv-control' }, [el('label', { class: 'dk-label', for: 'sv-label', text: 'Name this passkey' }), label]),
    errors,
    submit,
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errors.replaceChildren();
    const problem = codeProblem(code.value);
    fieldError(code, problem);
    if (problem) { code.focus(); return; }
    submit.disabled = true;
    submit.textContent = 'Waiting for your passkey…';
    setStatus('');
    try {
      await enroll(code.value, label.value);
      code.value = '';
      await refresh();
      openLinkedEditor();
      setStatus('Passkey added. You can reveal and save secrets now.', 'success');
    } catch (error) {
      const message = error instanceof RequestError ? error.message
        : cancelledByBrowser(error) ? 'The passkey prompt closed before it finished. Your setup code still works: tap Set up passkey again.'
          : 'Passkey setup did not finish. Your setup code still works: tap Set up passkey again.';
      errors.append(callout(message, 'danger'));
    } finally {
      submit.disabled = false;
      submit.textContent = 'Set up passkey';
    }
  });
  return el('div', { class: 'dk-card sv-enroll' }, [
    el('h2', { class: 'sv-section__title', id: 'sv-enroll-title', text: title }),
    el('p', { class: 'sv-note', text }),
    el('ol', { class: 'sv-steps' }, [
      el('li', {}, [
        el('p', { class: 'sv-step__title', text: 'Get a setup code' }),
        el('p', { class: 'sv-note', text: 'Ask your assistant to run this, or run it yourself on a computer where dataops is signed in. It prints a code like ABCD-2345.' }),
        el('div', { class: 'dk-code-block sv-command' }, [
          el('pre', {}, [el('code', { text: command })]),
          copyButton(command, 'Copy command'),
        ]),
      ]),
      el('li', {}, [
        el('p', { class: 'sv-step__title', text: 'Enter it here' }),
        form,
      ]),
      el('li', {}, [
        el('p', { class: 'sv-step__title', text: 'Confirm on this device' }),
        el('p', { class: 'sv-note', text: 'Your phone asks for your fingerprint, face or screen lock. If you close that prompt, the same code still works.' }),
      ]),
    ]),
  ]);
}

function renderPasskeys() {
  const section = $('sv-passkeys');
  section.replaceChildren();
  if (state.passkeys.length === 0) return;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  const details = el('details', {}, [
    el('summary', { class: 'sv-note', text: 'Add another passkey' }),
    enrollForm({ title: 'Add another passkey', text: 'Each device needs its own passkey and its own setup code.' }),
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
  state.secrets = data.secrets;
  state.passkeys = data.passkeys;
  state.audit = data.audit;
  state.user = data.user;
  state.setupCodeCommand = data.setupCodeCommand;
  state.hideAfterSeconds = data.hideAfterSeconds || 30;
  $('sv-identity').textContent = data.user.name;
  if (!keepOpen) hideOpen();
  renderList();
  const missing = isDetail && !state.secrets.some((secret) => secret.name === linkedName);
  $('sv-audit').hidden = missing;
  $('sv-passkeys').hidden = missing;
  if (missing) {
    $('sv-enroll').hidden = true;
    return;
  }
  renderEnroll();
  renderAudit();
  // Re-rendering the passkey list would wipe a half-typed code in its form.
  if (!$('sv-passkeys').querySelector('details[open]')) renderPasskeys();
}

async function start() {
  applyTheme();
  if (isDetail) {
    $('sv-all-secrets').hidden = false;
    $('sv-secrets-title').textContent = 'Requested secret';
    for (const id of ['sv-count', 'sv-add', 'sv-filter-label', 'sv-filter']) $(id).hidden = true;
  }
  $('sv-filter').addEventListener('input', renderList);
  $('sv-add').addEventListener('click', () => openEditor('create'));
  // A value never outlives the page being visible; typed values never
  // outlive the page.
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideOpen(); });
  window.addEventListener('pagehide', () => { hideOpen(); closeEditor(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) openLinkedEditor(); });
  try {
    await refresh();
    openLinkedEditor();
  } catch (error) {
    $('sv-identity').textContent = '';
    setStatus(error instanceof RequestError ? error.message : 'Could not load your secrets. Reload to try again.', 'danger');
  }
  document.documentElement.dataset.pageReady = 'true';
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
