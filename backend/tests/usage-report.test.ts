import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { API_FEATURE_VALUES } from '../src/apiRequestTelemetry';
import usageCatalog from '../src/usageCatalog.json';
// @ts-expect-error -- plain ESM operator script without type declarations
import { catalogFeatures, formatTable, insightsRows, registryRoutes, summarize } from '../../scripts/usage-report.mjs';

describe('usage report script', () => {
  it('lists exactly the feature values the backend can emit', () => {
    assert.deepEqual(new Set(catalogFeatures(usageCatalog)), new Set(API_FEATURE_VALUES));
  });

  it('folds actors per feature, adds never-used features and sorts least used first', () => {
    const rows = insightsRows([
      [{ field: 'Feature', value: 'tasks' }, { field: 'Actor', value: 'browser' }, { field: 'requests', value: '40' }, { field: 'lastSeen', value: '2026-12-01 10:00:00.000' }],
      [{ field: 'Feature', value: 'tasks' }, { field: 'Actor', value: 'token:mira-hub' }, { field: 'requests', value: '5' }, { field: 'lastSeen', value: '2026-12-02 09:00:00.000' }],
      [{ field: 'Feature', value: 'books' }, { field: 'Actor', value: 'cli' }, { field: 'requests', value: '1' }, { field: 'lastSeen', value: '2026-11-03 08:00:00.000' }],
    ]);
    const summary = summarize(rows, {
      keyOf: (row: Record<string, string>) => row.Feature,
      countField: 'requests',
      known: ['tasks', 'books', 'tuition'].map((key) => ({ key })),
    });
    assert.deepEqual(summary.map((entry: { key: string; total: number }) => [entry.key, entry.total]), [['tuition', 0], ['books', 1], ['tasks', 45]]);
    assert.deepEqual(summary[2].actors, { browser: 40, 'token:mira-hub': 5 });
    assert.equal(summary[2].lastSeen, '2026-12-02 09:00:00.000');
    const table = formatTable('API features', summary, { label: 'feature' });
    assert.match(table, /tuition\s+0\s+never/);
    assert.match(table, /tasks\s+45\s+2026-12-02 09:00\s+browser 40, token:mira-hub 5/);
  });

  it('lists canonical registry routes only', () => {
    const routes = registryRoutes({ '/a': { view: 'a' }, '/b': { view: 'b', canonicalPath: '/a' }, '/c/:id': { view: 'c' } });
    assert.deepEqual(routes, [{ key: '/a', view: 'a' }, { key: '/c/:id', view: 'c' }]);
  });
});
