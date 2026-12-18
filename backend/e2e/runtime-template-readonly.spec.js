const { test, expect } = require('@playwright/test');
const { recordCapabilityEvidence } = require('./helpers/capability-evidence');

test.describe('Git-authored runtime templates', () => {
  test('pins template step edits over the Git base and creates cards from the pin', async ({ page, request }, testInfo) => {
    const list = await request.get('/api/templates');
    expect(list.status()).toBe(200);
    const templates = (await list.json()).templates;
    const template = templates.find((item) => item.type === 'synthetic-git-workflow');
    expect(template).toBeTruthy();

    const patchResponse = await request.patch(`/api/templates/${template.id}`, { data: { name: 'Must not persist' } });
    expect(patchResponse.status()).toBe(405);

    const collectionDelete = await request.delete('/api/templates');
    expect(collectionDelete.status()).toBe(405);

    const deleteResponse = await request.delete(`/api/templates/${template.id}`, {
      data: { expectedVersion: template.version, revision: template.revision },
    });
    expect(deleteResponse.status()).toBe(409);
    expect((await deleteResponse.json()).code).toBe('cannot-delete-git-template');

    await page.goto(`/templates?templateId=${encodeURIComponent(template.id)}`);
    await expect(page.getByRole('heading', { name: /Synthetic Git-authored workflow/ })).toBeVisible();
    const projection = page.locator('.runtime-template-projection');
    // The record: where it is authored, its facts, one filled button, and
    // nothing to reset while the Git version is in use.
    await expect(projection.locator('.dk-record__context')).toHaveText('Manual template · Authored in Git');
    await expect(projection.locator('.dk-record__state')).toContainText('1 step');
    await expect(projection.locator('.dk-button--primary')).toHaveText(['Start card']);
    await expect(projection.locator('[data-dk-record-more]')).toHaveCount(0);
    const source = projection.locator('[data-template-section="source"]');
    await expect(source).toHaveJSProperty('open', false);
    await expect(source.locator('summary')).toContainText('Authored in Git');
    await expect(source.getByText('workflow-templates/synthetic-git-workflow.yaml')).toBeHidden();
    await source.locator('summary').click();
    await expect(source.getByText('workflow-templates/synthetic-git-workflow.yaml')).toBeVisible();
    await expect(source.getByRole('button', { name: 'Copy path' })).toBeVisible();
    await expect(page.getByText('0123456789ab')).toBeVisible();
    await expect(source.getByText(/comes from the workflow file in the knowledge repository/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'New runtime template' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save template' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete template' })).toHaveCount(0);

    // Edit definition pins the effective definition: the save is a
    // compare-and-swap PUT carrying the fetched version pair, so a stale form
    // cannot overwrite a newer pin or Git base. The editor takes the next
    // step's place and holds the one filled button while it is open.
    await projection.getByRole('button', { name: 'Edit definition' }).click();
    const editor = projection.locator('.template-editor');
    await expect(projection.locator('.dk-button--primary')).toHaveText(['Save definition']);
    const textarea = editor.locator('textarea');
    const definition = JSON.parse(await textarea.inputValue());
    definition.taskDefinitions[0].description = 'Prepare a synthetic output (pinned)';
    await textarea.fill(JSON.stringify(definition, null, 2));
    const savedResponse = page.waitForResponse((response) => (
      response.request().method() === 'PUT'
      && new URL(response.url()).pathname.endsWith(`/api/templates/${template.id}`)
    ));
    await editor.getByRole('button', { name: 'Save definition' }).click();
    expect((await savedResponse).status()).toBe(200);
    await expect(projection.getByRole('status').filter({ hasText: /Saved as version \d+\. New cards use this definition\./ })).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expect(projection.locator('.dk-record__state .dk-badge')).toHaveText('Edited in DataOps');
    // Reset is destructive: it lives in the More menu and confirms first.
    await projection.locator('[data-dk-record-more]').click();
    await projection.getByRole('menuitem', { name: 'Reset to the Git version…' }).click();
    await expect(page.locator('#confirm-ok')).toHaveClass(/dk-button--danger/);
    await page.locator('#confirm-cancel').click();
    await expect(projection.locator('.dk-record__state .dk-badge')).toHaveText('Edited in DataOps');

    await projection.getByRole('button', { name: 'Start card' }).click();
    const form = page.locator('.quick-form-overlay');
    await expect(form.getByRole('combobox', { name: 'Template', exact: true })).toHaveValue(template.id);
    await form.getByLabel('Card title').fill('Synthetic pinned card');
    const createdResponse = page.waitForResponse((response) => (
      response.request().method() === 'POST'
      && new URL(response.url()).pathname.endsWith('/api/cards')
    ));
    await form.getByRole('button', { name: 'Create card' }).click();
    const createdReply = await createdResponse;
    expect(createdReply.status()).toBe(201);
    const created = await createdReply.json();
    const cardTasks = await (await request.get(`/api/tasks?cardId=${encodeURIComponent(created.card.id)}`)).json();
    expect(cardTasks.tasks.map((task) => task.description)).toContain('Prepare a synthetic output (pinned)');
    recordCapabilityEvidence(testInfo, [{
      route: '/templates?templateId=<id>',
      roleId: 'admin',
      stateIds: ['templates.read-only', 'templates.step-edits', 'templates.source-revision', 'templates.create-card', 'templates.method-not-allowed'],
    }]);
  });

  test('keeps template failures and stale deep links honest', async ({ page, request }, testInfo) => {
    await request.post('/__e2e__/route-faults', {
      data: { faults: [{ method: 'GET', path: '/api/templates', status: 503 }] },
    });
    await page.goto('/templates');
    await expect(page.getByText('Runtime templates unavailable')).toBeVisible();
    await expect(page.locator('.runtime-template-inspector')).toContainText('Synthetic route failure (503)');
    // The Templates section also states its own load outcome (#204 slice 1).
    const templatesSummary = page.locator('[data-summary-id="tasks-templates"]');
    await expect(templatesSummary).toHaveAttribute('data-summary-state', /partial|unavailable/);
    await expect(templatesSummary.locator('.surface-summary-detail')).toHaveText('Synthetic route failure (503)');
    await request.delete('/__e2e__/route-faults');

    // A stale link keeps the list and says which template is missing in the pane.
    await page.goto('/templates?templateId=missing-git-template');
    const pane = page.locator('.runtime-template-projection');
    await expect(pane.getByRole('heading', { name: 'Template not found', level: 2 })).toBeVisible();
    await expect(pane).toContainText('missing-git-template');
    await expect(page.locator('.runtime-template-row').first()).toBeVisible();
    await pane.getByRole('button', { name: 'Return to templates' }).click();
    await expect(pane).toContainText('Choose a template');
    recordCapabilityEvidence(testInfo, [{
      route: '/templates?templateId=<id>',
      roleId: 'admin',
      stateIds: ['templates.failure'],
    }]);
  });
});

for (const [width, height] of [[1440, 900], [1280, 800], [375, 667], [390, 844]]) {
  test(`template preview guidance and Start card at ${width}x${height}`, async ({ page }) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const out = path.resolve(__dirname, '../../.tmp/demo-c-after');
    fs.mkdirSync(out, { recursive: true });
    await page.setViewportSize({ width, height });
    await page.goto('/templates');
    const empty = page.locator('.runtime-template-projection .dk-split__empty');
    await expect(empty).toContainText('Choose a template');
    await expect(empty).toContainText('Use Start card');
    await expect(page.locator('.runtime-template-row-open')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start card', exact: true })).toHaveCount(0);
    if (width > 1000) {
      // Both panes must be laid out (not merely present in the DOM) before
      // measuring; a bounding box is null while the surface is still rendering.
      const list = page.locator('.runtime-template-inspector .dk-split__list');
      await expect(list).toBeVisible();
      await expect(empty).toBeVisible();
      await expect.poll(async () => {
        const listBox = await list.boundingBox();
        const emptyBox = await empty.boundingBox();
        return listBox && emptyBox ? emptyBox.x - (listBox.x + listBox.width) : null;
      }).toBeGreaterThanOrEqual(0);
    }
    await page.screenshot({ path: path.join(out, `templates-${width}x${height}.png`) });
    await page.locator('.runtime-template-row').first().click();
    await expect(page.locator('.runtime-template-projection').getByRole('button', { name: 'Start card' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start card', exact: true })).toHaveCount(1);
    await expect(page.locator('.runtime-template-projection').getByRole('button', { name: 'Create card' })).toHaveCount(0);
    await page.screenshot({ path: path.join(out, `template-detail-${width}x${height}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
