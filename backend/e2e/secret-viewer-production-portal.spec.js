const net = require('net');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

// The secret viewer on a 390px phone, signed in through the production
// browser-cookie path, with Chromium's virtual WebAuthn authenticator standing
// in for Face ID. The stored value is a non-sensitive placeholder.
const ALEXEY_ID = '00000000-0000-0000-0000-000000000003';
const SECRET = 'test.viewer-demo';
const PLACEHOLDER = 'placeholder-not-a-secret-42';
const SCREENSHOTS = process.env.SECRET_VIEWER_SCREENSHOT_DIR || '';
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const SMALL_PHONE = { viewport: { width: 360, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1280, height: 900 };
// Throwaway names the web form creates; deleted at the end of the test.
const WEB_SECRET = 'test.web-form-demo';
const WEB_PLACEHOLDER = 'placeholder-web-created-77';
const WEB_UPDATED = 'placeholder-web-updated-78';
const WEB_SECOND_FIELD = 'placeholder-web-second-field-79';

let server;
let origin;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function shot(page, name) {
  if (SCREENSHOTS) await page.screenshot({ path: path.join(SCREENSHOTS, `${name}.png`), fullPage: true });
}

async function virtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

test.describe('secret viewer on a phone', () => {
  test.beforeAll(async () => {
    // WebAuthn needs a domain (not an IP) as relying party, and the origin
    // must be known before the server starts, so pin the port up front.
    const port = await freePort();
    origin = `http://localhost:${port}`;
    server = await startOwnedTestServer({
      environment: {
        PORT: String(port),
        SKIP_AUTH: 'false',
        WORK_ENGINE_AUTH_MODE: 'portal',
        AUTH_BASE_URL: 'https://auth.example.test',
        AUTH_ISSUER: 'https://issuer.example.test/pool',
        AUTH_CLIENT_ID: 'dataops-client',
        AUTH_CALLBACK_URL: `${origin}/auth/callback`,
        AUTH_LOGOUT_URL: `${origin}/`,
        DTC_CACHE_ROOT: createDocsCacheRoot('secret-viewer-production-portal'),
        E2E_BROWSER_SESSION_USER_ID: ALEXEY_ID,
        E2E_SECRET_VIEWER: '1',
      },
    });
  });

  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  test('lists names, refuses SSO-only and password-only, reveals with a user-verified passkey, audits, and hides', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: origin });
    const page = await context.newPage();
    await page.clock.install();
    await page.goto('/__e2e__/browser-session');
    const stored = await context.request.put(`/api/secrets/${SECRET}`, { data: { fields: { value: PLACEHOLDER } } });
    expect(stored.status()).toBe(200);
    const other = await context.request.put(`/api/secrets/${SECRET}-other`, { data: { fields: { value: PLACEHOLDER } } });
    expect(other.status()).toBe(200);

    const pageResponse = await page.goto('/secrets');
    expect(pageResponse.headers()['cache-control']).toContain('no-store');
    expect(await pageResponse.text()).not.toContain(PLACEHOLDER);
    await expect(page.getByRole('heading', { name: 'Secrets', level: 1 })).toBeVisible();
    await expect(page.getByText(SECRET, { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up your passkey' })).toBeVisible();
    await expect(page.getByRole('button', { name: `Reveal ${SECRET}`, exact: true })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot(page, '01-list-before-passkey');

    const secretLink = page.getByRole('link', { name: SECRET, exact: true });
    await expect(secretLink).toHaveAttribute('href', `/secrets/${SECRET}`);
    await secretLink.click();
    await expect(page).toHaveURL(`${origin}/secrets/${SECRET}`);
    await expect(page.getByRole('heading', { name: 'Set up your passkey' })).toBeVisible();
    await expect(page.getByRole('button', { name: `Update ${SECRET}`, exact: true })).toBeDisabled();
    await expect(page.locator('#sv-editor')).toBeHidden();

    // SSO-only: the signed-in session with no passkey assertion.
    const ssoOnly = await context.request.post('/api/secret-viewer/reveal', { data: { name: SECRET }, headers: { origin } });
    expect(ssoOnly.status()).toBe(401);
    expect((await ssoOnly.json()).code).toBe('passkey_required');
    expect(await ssoOnly.text()).not.toContain(PLACEHOLDER);
    // Password-only: a password where the passkey assertion should be.
    const passwordOnly = await context.request.post('/api/secret-viewer/reveal', { data: { name: SECRET, password: 'placeholder-password' }, headers: { origin } });
    expect(passwordOnly.status()).toBe(401);
    expect(await passwordOnly.text()).not.toContain(PLACEHOLDER);

    const { cdp, authenticatorId } = await virtualAuthenticator(page);
    const { code } = await (await context.request.post('/__e2e__/secret-viewer-setup-code')).json();
    await page.getByLabel('Setup code').fill(code);
    await page.getByRole('button', { name: 'Set up passkey' }).click();
    await expect(page.getByText('Passkey added. You can reveal and save secrets now.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your passkeys' })).toBeVisible();
    await expect(page.getByRole('heading', { name: `Update ${SECRET}` })).toBeVisible();

    const missingPage = await page.goto('/secrets/this-secret-does-not-exist.invalid');
    expect(missingPage.headers()['content-type']).toContain('text/html');
    await expect(page.getByText('Secret not found.')).toBeVisible();
    await expect(page.locator('[data-secret]')).toHaveCount(0);
    await expect(page.locator('#sv-editor')).toBeHidden();
    await expect(page.getByRole('link', { name: 'All secrets' })).toHaveAttribute('href', '/secrets');
    await shot(page, '01a-missing-secret');

    await page.goto('/secrets/test%2Eviewer-demo/');
    await expect(page.getByRole('heading', { name: `Update ${SECRET}` })).toBeVisible();
    await expect(page.getByLabel('Field', { exact: true })).toHaveValue('value');
    await expect(page.getByLabel('Replacement value', { exact: true })).toBeEmpty();
    await expect(page.locator('[data-secret]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: `Reveal ${SECRET}`, exact: true })).toBeVisible();
    await expect(page.getByRole('searchbox')).toBeHidden();
    await expect(page.locator('.sv-field__value')).toHaveCount(0);
    await shot(page, '01b-direct-link-before-reveal');

    const options = page.waitForResponse((response) => response.url().endsWith('/api/secret-viewer/reveal/options'));
    await page.getByRole('button', { name: `Reveal ${SECRET}` }).click();
    expect((await (await options).json()).publicKey.userVerification).toBe('required');
    const value = page.locator('.sv-field__value');
    await expect(value).toHaveText(PLACEHOLDER);
    await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
    await expect(page.getByText(/Hides in \d+s/)).toBeVisible();
    expect(page.url()).not.toContain(PLACEHOLDER);
    await expect(page.locator('.sv-audit__item').first()).toContainText('Revealed');
    await expect(page.locator('.sv-audit__item').first()).toContainText(SECRET);
    await expect(page.locator('#sv-audit-list')).not.toContainText(PLACEHOLDER);
    await shot(page, '02-revealed-with-audit');

    await page.clock.fastForward(31_000);
    await expect(value).toHaveCount(0);
    await expect(page.getByText(PLACEHOLDER)).toHaveCount(0);
    await shot(page, '03-auto-hidden');

    // A passkey that does not verify the user (no Face ID / PIN) is refused.
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
    await page.getByRole('button', { name: `Reveal ${SECRET}` }).click();
    await expect(page.locator('.sv-message--danger')).toBeVisible();
    await expect(page.locator('.sv-field__value')).toHaveCount(0);
    await shot(page, '04-unverified-passkey-refused');
    await context.close();
  });

  test('on a 360px phone: clear passkey setup, then add and update a secret with a passkey, never echoing values', async ({ browser }) => {
    const context = await browser.newContext({ ...SMALL_PHONE, baseURL: origin });
    const page = await context.newPage();
    await page.goto('/__e2e__/browser-session');
    // The first test enrolled a passkey on another virtual device; start clean
    // so this device walks through first-time setup.
    await context.request.post('/__e2e__/secret-viewer-reset-passkeys');
    await page.goto('/secrets');

    // Getting a setup code is spelled out, with the exact command to copy.
    await expect(page.getByRole('heading', { name: 'Set up your passkey' })).toBeVisible();
    await expect(page.locator('.sv-command code')).toHaveText('dataops secrets passkey-code alexey@datatalks.club');
    await expect(page.getByRole('button', { name: 'Copy command' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add secret' })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await shot(page, '360-01-passkey-setup');

    // A mistyped code is caught on the phone, before it reaches the server.
    await page.getByLabel('Setup code').fill('abcd-12o4');
    await page.getByRole('button', { name: 'Set up passkey' }).click();
    await expect(page.locator('.dk-field-error')).toContainText('never contain 0, O, 1 or I');
    await shot(page, '360-02-setup-code-typo');

    await virtualAuthenticator(page);
    const { code } = await (await context.request.post('/__e2e__/secret-viewer-setup-code')).json();
    // A dismissed passkey prompt does not use the code up.
    await page.getByLabel('Setup code').fill(code.replace('-', '').toLowerCase());
    await expect(page.getByLabel('Setup code')).toHaveValue(code);
    await page.evaluate(() => {
      const original = navigator.credentials.create.bind(navigator.credentials);
      navigator.credentials.create = async () => { navigator.credentials.create = original; throw new DOMException('closed', 'NotAllowedError'); };
    });
    await page.getByRole('button', { name: 'Set up passkey' }).click();
    await expect(page.getByText('Your setup code still works')).toBeVisible();
    await shot(page, '360-03-prompt-closed-code-still-works');
    await page.getByRole('button', { name: 'Set up passkey' }).click();
    await expect(page.getByText('Passkey added. You can reveal and save secrets now.')).toBeVisible();

    // Add a secret.
    await page.getByRole('button', { name: 'Add secret' }).click();
    await expect(page.getByRole('heading', { name: 'Add a secret' })).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill(WEB_SECRET);
    await expect(page.getByLabel('Field', { exact: true })).toHaveValue('api_key');
    await page.getByLabel('Value', { exact: true }).fill(WEB_PLACEHOLDER);
    await expect(page.getByLabel('Value', { exact: true })).toHaveAttribute('type', 'password');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await shot(page, '360-04-add-form');
    const options = page.waitForResponse((response) => response.url().endsWith('/api/secret-viewer/write/options'));
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/secret-viewer/write'));
    await page.getByRole('button', { name: 'Save with passkey' }).click();
    expect((await (await options).json()).publicKey.userVerification).toBe('required');
    const savedResponse = await saved;
    expect(savedResponse.status()).toBe(201);
    expect(await savedResponse.text()).not.toContain(WEB_PLACEHOLDER);
    await expect(page.getByText(`Added ${WEB_SECRET}: api_key.`)).toBeVisible();
    await expect(page.locator('#sv-editor')).toBeHidden();
    expect(await page.content()).not.toContain(WEB_PLACEHOLDER);
    await expect(page.locator(`[data-secret="${WEB_SECRET}"] .sv-row__fields`)).toHaveText('api_key');
    await expect(page.locator('.sv-audit__item').first()).toContainText('Added');
    await shot(page, '360-05-added');

    // The CLI route (`dataops secrets get`) reads what the form wrote.
    const cliRead = await context.request.get(`/api/secrets/${WEB_SECRET}`);
    expect((await cliRead.json()).secret.fields).toEqual({ api_key: WEB_PLACEHOLDER });

    // Add a second field without replacing the first value.
    await page.getByRole('link', { name: WEB_SECRET, exact: true }).click();
    await expect(page).toHaveURL(`${origin}/secrets/${WEB_SECRET}`);
    await expect(page.getByRole('heading', { name: `Update ${WEB_SECRET}` })).toBeVisible();
    await expect(page.getByLabel('Field', { exact: true })).toHaveValue('api_key');
    await expect(page.getByLabel('Field', { exact: true })).not.toBeEditable();
    await expect(page.getByLabel('Replacement value', { exact: true })).toBeEmpty();
    await page.getByRole('button', { name: 'Add field' }).click();
    const newName = page.getByLabel('New field name');
    const newValue = page.getByLabel('New field value');
    await expect(newName).toBeFocused();
    await newName.fill('client_id');
    await page.getByRole('button', { name: 'Save with passkey' }).click();
    await expect(page.getByText('Enter a value for this new field.')).toBeVisible();
    await newName.fill('api_key');
    await newValue.fill(WEB_SECOND_FIELD);
    await page.getByRole('button', { name: 'Save with passkey' }).click();
    await expect(page.getByText('That field already exists.', { exact: false })).toBeVisible();
    await newName.fill('client_id');
    const addedField = page.waitForResponse((response) => response.url().endsWith('/api/secret-viewer/write'));
    await page.getByRole('button', { name: 'Save with passkey' }).click();
    const addedFieldResponse = await addedField;
    expect(addedFieldResponse.status()).toBe(200);
    expect((await addedFieldResponse.json()).secret.written).toEqual(['client_id']);
    await expect(page.getByText(`Updated ${WEB_SECRET}: client_id.`)).toBeVisible();
    expect((await (await context.request.get(`/api/secrets/${WEB_SECRET}`)).json()).secret.fields)
      .toEqual({ api_key: WEB_PLACEHOLDER, client_id: WEB_SECOND_FIELD });

    // Reopen the linked form and edit only the original field.
    await page.reload();
    await expect(page.getByRole('heading', { name: `Update ${WEB_SECRET}` })).toBeVisible();
    const originalField = page.locator('.sv-field-row').filter({ has: page.locator('input[data-role="key"][value="api_key"]') });
    await originalField.getByLabel('Replacement value', { exact: true }).fill(WEB_UPDATED);
    await shot(page, '360-06-update-form');
    await page.getByRole('button', { name: 'Save with passkey' }).click();
    await expect(page.getByText(`Updated ${WEB_SECRET}: api_key.`)).toBeVisible();
    expect(await page.content()).not.toContain(WEB_UPDATED);
    expect((await (await context.request.get(`/api/secrets/${WEB_SECRET}`)).json()).secret.fields)
      .toEqual({ api_key: WEB_UPDATED, client_id: WEB_SECOND_FIELD });

    // Desktop width for the design review.
    await page.getByRole('link', { name: 'All secrets' }).click();
    await page.setViewportSize(DESKTOP);
    await shot(page, 'desktop-01-list-after-save');
    await page.getByRole('button', { name: 'Add secret' }).click();
    await page.getByLabel('Name', { exact: true }).fill('test.desktop-demo');
    await page.getByRole('button', { name: 'Add field' }).click();
    await shot(page, 'desktop-02-add-form');
    await page.getByRole('button', { name: 'Cancel' }).click();

    // Throwaway secrets are deleted.
    expect((await context.request.delete(`/api/secrets/${WEB_SECRET}`)).status()).toBe(200);
    await context.close();
  });

  test('bearer credentials never reach the viewer', async ({ playwright }) => {
    const api = await playwright.request.newContext({ baseURL: origin });
    const response = await api.get('/api/secret-viewer', { headers: { authorization: 'Bearer not-a-real-token' } });
    expect(response.status()).toBe(401);
    await api.dispose();
  });

  test('redirects signed-out deep links to login with the full return path', async ({ request }) => {
    for (const path of ['/secrets', `/secrets/${SECRET}`, '/secrets/test.missing']) {
      const response = await request.get(`${origin}${path}`, { maxRedirects: 0 });
      expect(response.status()).toBe(302);
      expect(response.headers().location).toBe(`/login?return_to=${encodeURIComponent(path)}`);
    }
  });
});
