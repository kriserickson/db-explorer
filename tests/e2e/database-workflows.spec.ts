import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { join } from 'node:path';
import type { ConnectionConfig, ExecuteQueryResponse, ProjectManifest } from '../../src/api/types';

async function execute(request: APIRequestContext, projectId: string, connectionId: string, sql: string) {
  const response = await request.post('/api/queries/execute', { data: { projectId, connectionId, sql } });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as ExecuteQueryResponse;
}

async function chooseProject(page: Page, name: string) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Active project' }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function seedProject(request: APIRequestContext, rootPath: string, name: string) {
  const response = await request.post('/api/projects', { data: { name, rootPath, seedSample: true } });
  expect(response.ok()).toBeTruthy();
  const project = (await response.json()) as ProjectManifest;
  return { project, connection: project.connections[0] };
}

async function addDatabase(request: APIRequestContext, project: ProjectManifest, name: string) {
  const response = await request.post(`/api/projects/${project.id}/connections`, {
    data: { connection: { id: '', name, kind: 'Sqlite', filePath: join(project.rootPath, 'target.sqlite') } },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as ConnectionConfig;
}

test('production settings persist and protect table actions and query execution', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Production safeguards');
  await chooseProject(page, project.name);
  const connectionRow = page.getByText(connection.name, { exact: true }).first();
  await connectionRow.locator('../..').getByTitle('Edit connection').click();
  await page.getByRole('button', { name: 'Connection environment' }).click();
  await page.getByRole('option', { name: 'Production', exact: true }).click();
  const readOnly = page.getByRole('checkbox', { name: 'Read-only connection' });
  await expect(readOnly).toBeChecked();
  await readOnly.uncheck();
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(page.getByText('Allow writes on this production connection?')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).last().click();
  await readOnly.check();
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(readOnly).toBeHidden();

  await page.reload();
  await page.getByRole('button', { name: 'Active project' }).click();
  await page.getByRole('option', { name: project.name, exact: true }).click();
  await expect(page.getByText('Prod', { exact: true })).toBeVisible();
  await connectionRow.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'New Table…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  const writableAttempt = await execute(request, project.id, connection.id, 'DELETE FROM customers;');
  expect(writableAttempt.error).toContain('read-only');
  const mixedBatch = await execute(request, project.id, connection.id, 'SELECT 1; DELETE FROM customers;');
  expect(mixedBatch.error).toContain('read-only');
  const gridWrite = await request.post('/api/grid/apply', {
    data: { projectId: project.id, connectionId: connection.id, targetTable: 'customers',
      targetSchema: 'main', keyColumns: ['id'], updates: [], inserts: [], deletes: [{ id: 1 }] },
  });
  expect(gridWrite.status()).toBe(403);
  const allowed = await execute(request, project.id, connection.id, 'SELECT id FROM customers;');
  expect(allowed.error).toBeFalsy();
  expect(allowed.rows.length).toBeGreaterThan(0);
  expect(allowed.editability.editable).toBe(false);
});

test('compares schemas and previews a migration without changing its target', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Schema comparison');
  const target = await addDatabase(request, project, 'Migration target');
  expect((await execute(request, project.id, connection.id, 'CREATE TABLE catalog_extra (id INTEGER PRIMARY KEY, title TEXT);')).error).toBeFalsy();
  expect((await execute(request, project.id, target.id, 'CREATE TABLE target_only_sample (id INTEGER PRIMARY KEY);')).error).toBeFalsy();
  expect((await execute(request, project.id, connection.id, 'CREATE TABLE comparable (id INTEGER PRIMARY KEY, label TEXT);')).error).toBeFalsy();
  expect((await execute(request, project.id, target.id, 'CREATE TABLE comparable (id INTEGER PRIMARY KEY);')).error).toBeFalsy();
  await chooseProject(page, project.name);

  await page.getByText(connection.name, { exact: true }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Compare Schemas…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Compare Schemas' });
  await expect(dialog.getByRole('button', { name: 'Target connection' })).toHaveText(/Migration target/);
  await dialog.getByRole('button', { name: 'Compare', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Migration SQL' })).toHaveValue(/CREATE TABLE catalog_extra/);
  await expect(dialog.getByRole('textbox', { name: 'Migration SQL' })).toHaveValue(/ALTER TABLE "comparable" ADD "label" TEXT/);
  await dialog.getByRole('button', { name: /target_only_sample/ }).click();
  await expect(dialog.getByText('This object will be kept.')).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Target DDL' })).toHaveValue(/CREATE TABLE target_only_sample/);
  await dialog.getByRole('button', { name: 'Open SQL Preview in Console' }).click();
  await expect(page.getByText('Schema Migration Preview', { exact: true })).toBeVisible();

  const outcome = await execute(request, project.id, target.id, "SELECT name FROM sqlite_schema WHERE name = 'catalog_extra';");
  expect(outcome.rows).toEqual([]);
});

test('maps CSV headers, blocks invalid data, and imports validated rows', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'CSV validation');
  expect((await execute(request, project.id, connection.id, 'CREATE TABLE csv_contacts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, amount INTEGER NOT NULL);')).error).toBeFalsy();
  await chooseProject(page, project.name);
  const row = page.getByText(connection.name, { exact: true }).first();
  const treeRow = row.locator('../..');
  if (await treeRow.getAttribute('aria-expanded') !== 'true') await row.click();
  await treeRow.getByTitle('Refresh databases & schema').click();
  const table = page.getByText('csv_contacts', { exact: true });
  await expect(table).toBeVisible();
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Import CSV…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import CSV' });
  const upload = async (body: string) => {
    await dialog.getByLabel('CSV file').setInputFiles({
      name: 'contacts.csv', mimeType: 'text/csv', buffer: Buffer.from(body),
    });
    await dialog.getByRole('button', { name: 'Preview CSV' }).click();
    await dialog.getByRole('button', { name: 'Map CSV field 2: balance' }).click();
    await page.getByRole('option', { name: /amount \(INTEGER\)/ }).click();
    await dialog.getByRole('button', { name: 'Validate Mapping' }).click();
  };
  await upload('name,balance\nAda,nope');
  await expect(dialog.getByLabel('Validation issues')).toContainText('Line 2');
  await expect(dialog.getByRole('button', { name: 'Import 1 row' })).toBeDisabled();

  await upload('name,balance\n"Ada, PhD",12\nGrace,7');
  await expect(dialog.getByRole('status')).toContainText('2 data rows · 0 invalid rows');
  await dialog.getByRole('button', { name: 'Import 2 rows' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Imported 2 rows into csv_contacts.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Import CSV…' }).click();
  await upload('name,balance\nLin,2\nGrace,500');
  await dialog.getByRole('button', { name: 'Import 2 rows' }).click();
  await expect(dialog.getByRole('alert')).toContainText('CSV line 3 failed');
  await expect(dialog.getByRole('alert')).toContainText('rolled back');
  const outcome = await execute(request, project.id, connection.id, 'SELECT name, amount FROM csv_contacts ORDER BY id;');
  expect(outcome.rows).toEqual([['Ada, PhD', 12], ['Grace', 7]]);
});

async function openTable(page: Page, connectionName: string, tableName: string) {
  const row = page.getByText(connectionName, { exact: true }).first();
  const treeRow = row.locator('../..');
  if (await treeRow.getAttribute('aria-expanded') !== 'true') await row.click();
  await treeRow.getByTitle('Refresh databases & schema').click();
  const table = page.getByText(tableName, { exact: true }).first();
  await expect(table).toBeVisible();
  return table;
}

test('opens Script Table As beside the table menu by hover and keyboard', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Table scripting');
  await chooseProject(page, project.name);
  const table = await openTable(page, connection.name, 'orders');
  const menu = page.getByRole('menu', { name: 'Context menu' });
  const scriptAs = menu.getByRole('menuitem', { name: 'Script Table As' });
  const submenu = page.getByRole('menu', { name: 'Script Table As' });

  await table.click({ button: 'right' });
  await expect(submenu).toBeHidden();
  await scriptAs.hover();
  await expect(submenu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Show DDL' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Select All Rows' })).toBeFocused();
  const mainBounds = (await menu.boundingBox())!;
  await expect.poll(async () => (await submenu.boundingBox())?.x).toBeGreaterThanOrEqual(mainBounds.x + mainBounds.width);

  await menu.getByRole('menuitem', { name: 'Show DDL' }).hover();
  await expect(submenu).toBeHidden();
  await scriptAs.focus();
  await page.keyboard.press('ArrowRight');
  await expect(submenu.getByRole('menuitem', { name: 'CREATE', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(submenu).toBeHidden();
  await expect(scriptAs).toBeFocused();

  await scriptAs.hover();
  await submenu.getByRole('menuitem', { name: 'SELECT', exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(submenu).toBeHidden();
  await expect(page.getByText('SELECT orders', { exact: true })).toBeVisible();

  // Open the same table menu with its anchor at the far edge of the window.
  await table.evaluate((element) => {
    element.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: window.innerWidth - 5, clientY: 120,
    }));
  });
  await scriptAs.hover();
  await expect(submenu).toBeVisible();
  const edgeBounds = (await menu.boundingBox())!;
  await expect.poll(async () => {
    const bounds = await submenu.boundingBox();
    return bounds ? bounds.x + bounds.width : Infinity;
  }).toBeLessThanOrEqual(edgeBounds.x);
});

test('filters across the full result and navigates a composite foreign key', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Grid navigation');
  const seed = await execute(request, project.id, connection.id, `
    CREATE TABLE linked_accounts (region TEXT, code INTEGER, label TEXT, PRIMARY KEY (region, code));
    INSERT INTO linked_accounts VALUES ('west', 1, 'West customer'), ('east', 1, 'East customer');
    CREATE TABLE filtered_example (
      id INTEGER PRIMARY KEY, region TEXT, account_code INTEGER, label TEXT,
      FOREIGN KEY (region, account_code) REFERENCES linked_accounts
    );
    WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 125)
    INSERT INTO filtered_example
    SELECT x, 'west', 1, CASE WHEN x = 120 THEN 'Literal 100% complete' ELSE 'Literal 100X complete' END FROM n;
  `);
  expect(seed.error).toBeFalsy();
  await chooseProject(page, project.name);
  const table = await openTable(page, connection.name, 'filtered_example');
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select All Rows' }).click();
  await expect(page.getByRole('cell', { name: 'Literal 100% complete', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByLabel('Filter 1 column').selectOption('label');
  await page.getByLabel('Filter 1 value').fill('100%');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByRole('cell', { name: 'Literal 100% complete', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Literal 100X complete', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open related linked_accounts row' }).first().click();
  await expect(page.getByRole('cell', { name: 'West customer', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'East customer', exact: true })).toHaveCount(0);

  // Reverse Related Rows: from linked_accounts parent row, right-click to open referencing filtered_example rows
  await page.getByRole('cell', { name: 'West customer', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Open referencing filtered_example/ }).click();
  await expect(page.getByRole('cell', { name: 'Literal 100X complete', exact: true }).first()).toBeVisible();

  // Quick cell action: Filter by this value runs server-side filter across the table
  await page.getByRole('cell', { name: 'Literal 100X complete', exact: true }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Filter by this value' }).click();
  await expect(page.getByRole('button', { name: 'Remove server filter on label' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Literal 100% complete', exact: true })).toHaveCount(0);
});

test('opens estimated plans, the ER diagram, and the session monitor', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Database insights');
  await chooseProject(page, project.name);
  const table = await openTable(page, connection.name, 'orders');
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select All Rows' }).click();
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Explain', exact: true }).click();
  const plan = page.getByRole('region', { name: 'Explain Plan' });
  await expect(plan.getByLabel('Plan database origin')).toContainText(connection.name);
  await expect(plan.getByLabel('Plan operators')).toContainText(/SCAN|SEARCH/);
  await plan.getByRole('button', { name: 'Raw plan', exact: true }).click();
  await expect(plan.getByLabel('Raw query plan')).toContainText(/SCAN|SEARCH/);
  await plan.getByRole('button', { name: 'Clear explain plan' }).click();

  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'ER Diagram…' }).click();
  const diagram = page.getByRole('dialog', { name: 'ER Diagram' });
  await expect(diagram.getByRole('button', { name: 'main.customers', exact: true })).toBeVisible();
  await expect(diagram.getByText(/customer_id → id/).first()).toBeVisible();
  await diagram.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByText(connection.name, { exact: true }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Sessions and Locks…' }).click();
  const monitor = page.getByRole('dialog', { name: 'Sessions and Locks' });
  await expect(monitor.getByText(/DB Explorer sessions · [1-9]/)).toBeVisible();
  await expect(monitor.getByRole('columnheader', { name: 'Blocked by' })).toBeVisible();
});

test('previews and inserts sandbox rows with existing foreign keys', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Sandbox data');
  const destination = `/api/projects/${project.id}/connections/${connection.id}/test-data`;
  expect((await execute(request, project.id, connection.id, `
    CREATE TABLE sandbox_people (
      id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      customer_id INTEGER NOT NULL REFERENCES customers (id)
    );
  `)).error).toBeFalsy();
  const blocked = await request.post(`${destination}/preview`, {
    data: { schema: 'main', table: 'sandbox_people', database: null, count: 3, seed: 42 },
  });
  expect(blocked.status()).toBe(403);
  const saved = await request.post(`/api/projects/${project.id}/connections`, {
    data: { connection: { ...connection, environment: 'Development', readOnly: false } },
  });
  expect(saved.ok()).toBeTruthy();

  await chooseProject(page, project.name);
  const table = await openTable(page, connection.name, 'sandbox_people');
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Generate Test Data…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Generate Test Data' });
  await dialog.getByLabel('Rows', { exact: true }).fill('3');
  await dialog.getByLabel('Seed', { exact: true }).fill('42');
  await dialog.getByRole('button', { name: 'Preview rows' }).click();
  await expect(dialog.getByRole('table', { name: 'Generated row preview' })).toContainText('@example.test');
  await expect(dialog.getByText(/uses existing parent rows/)).toBeVisible();
  expect((await execute(request, project.id, connection.id, 'SELECT COUNT(*) FROM sandbox_people;')).rows).toEqual([[0]]);
  await dialog.getByRole('button', { name: 'Insert 3 test rows' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Inserted 3 test rows into sandbox_people.');
  const populated = await execute(request, project.id, connection.id,
    'SELECT COUNT(*) FROM sandbox_people p JOIN customers c ON c.id = p.customer_id;');
  expect(populated.rows).toEqual([[3]]);
});

test('compares table data across databases and previews sync SQL without changing target', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Data comparison');
  const target = await addDatabase(request, project, 'Staging target');
  expect((await execute(request, project.id, connection.id, `
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL);
    INSERT INTO inventory VALUES (1, 'A-1', 10), (2, 'B-2', 25), (3, 'C-3', 5);
  `)).error).toBeFalsy();
  expect((await execute(request, project.id, target.id, `
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL);
    INSERT INTO inventory VALUES (1, 'A-1', 10), (2, 'B-2', 19), (4, 'D-4', 8);
  `)).error).toBeFalsy();

  await chooseProject(page, project.name);
  const table = await openTable(page, connection.name, 'inventory');
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Compare Data…' }).click();

  const dialog = page.getByRole('dialog', { name: 'Compare Data' });
  await expect(dialog.getByRole('button', { name: 'Target connection' })).toHaveText(/Staging target/);
  await expect(dialog.getByRole('button', { name: 'Target table' })).toHaveText(/inventory/);
  await dialog.getByRole('button', { name: 'Compare Data', exact: true }).click();

  await expect(dialog.getByRole('status')).toContainText('1 identical');
  await expect(dialog.getByRole('status')).toContainText('1 missing in target');
  await expect(dialog.getByRole('status')).toContainText('1 changed');
  await expect(dialog.getByRole('status')).toContainText('1 only in target');
  await expect(dialog.getByRole('table', { name: 'Data comparison differences' })).toContainText('25');
  await expect(dialog.getByRole('table', { name: 'Data comparison differences' })).toContainText('19');

  await dialog.getByRole('button', { name: 'Sync SQL', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Data sync SQL' })).toHaveValue(/INSERT INTO "inventory"/);
  await expect(dialog.getByRole('textbox', { name: 'Data sync SQL' })).toHaveValue(/UPDATE "inventory" SET "qty" = 25 WHERE "id" = 2;/);
  await expect(dialog.getByRole('textbox', { name: 'Data sync SQL' })).toHaveValue(/-- DELETE FROM "inventory" WHERE "id" = 4;/);

  await dialog.getByRole('button', { name: 'Open Sync SQL in Console' }).click();
  await expect(page.getByText('Data Sync · inventory', { exact: true })).toBeVisible();

  const checkTarget = await execute(request, project.id, target.id, 'SELECT qty FROM inventory WHERE id = 2;');
  expect(checkTarget.rows).toEqual([[19]]);
});

test('views pretty-printed JSON, inspects tree, and saves edits minified without extra spacing', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'JSON cell editor');
  expect((await execute(request, project.id, connection.id, `
    CREATE TABLE json_docs (id INTEGER PRIMARY KEY, payload JSON, meta TEXT);
    INSERT INTO json_docs VALUES (
      1,
      '{"accountId":9007199254740993,"user":{"name":"Ada","active":true},"tags":["sql","db"]}',
      '{"origin":"text-col"}'
    );
  `)).error).toBeFalsy();

  await chooseProject(page, project.name);
  await expect(page.getByRole('button', { name: 'Active connection' })).toContainText(connection.name);
  const table = await openTable(page, connection.name, 'json_docs');
  await table.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select All Rows' }).click();

  // Open JSON editor from the cell action button
  await page.getByRole('button', { name: 'View or edit JSON for payload' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'JSON Editor: payload' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('status')).toContainText('Valid JSON');
  await expect(dialog.getByRole('status')).toContainText('Object · 3 keys');
  await expect(dialog.getByRole('status')).toContainText('Saved without extra spacing');

  // Inspect the interactive Tree view (including lossless 64-bit integer) and search within it
  await dialog.getByRole('tab', { name: 'Tree' }).click();
  const tree = dialog.getByRole('tree', { name: 'JSON tree' });
  await expect(tree).toContainText('9007199254740993');
  await expect(tree).toContainText('"Ada"');
  await expect(tree).toContainText('"tags"');
  await dialog.getByLabel('Filter JSON tree').fill('Ada');
  await expect(tree).toContainText('"Ada"');
  await dialog.getByRole('tab', { name: 'Editor' }).click();

  // Verify pretty-printed view (multiline) and edit with formatted JSON
  const monacoLines = dialog.locator('.monaco-editor .view-lines');
  await expect(monacoLines).toBeVisible();
  await expect(monacoLines).toContainText('"name": "Ada"');
  await expect.poll(() => dialog.locator('.monaco-editor .view-line').count()).toBeGreaterThan(5);

  const replaceEditorText = async (nextText: string) => {
    await page.evaluate((text) => {
      const w = window as unknown as {
        monaco?: { editor: { getModels: () => { getLanguageId: () => string; setValue: (v: string) => void }[] } };
      };
      const jsonModel = w.monaco?.editor.getModels().find((m) => m.getLanguageId() === 'json');
      if (!jsonModel) throw new Error('JSON Monaco model not found');
      jsonModel.setValue(text);
    }, nextText);
  };

  // Invalid JSON blocks staging
  await replaceEditorText('{"broken": }');
  await expect(dialog.getByRole('button', { name: 'Stage Value' })).toBeDisabled();

  // Valid JSON can be compacted & re-formatted in the editor, and saves minified without extra spacing or numeric precision loss
  const prettyUpdate = '{\n  "accountId": 9007199254740993,\n  "user": {\n    "name": "Grace",\n    "active": true\n  },\n  "tags": [\n    "sql",\n    "json"\n  ]\n}';
  await replaceEditorText(prettyUpdate);
  await expect(dialog.getByRole('status')).toContainText('Valid JSON');
  await dialog.getByRole('button', { name: 'Compact', exact: true }).click();
  await expect(dialog.locator('.monaco-editor .view-line')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Format', exact: true }).click();
  await expect.poll(() => dialog.locator('.monaco-editor .view-line').count()).toBeGreaterThan(5);
  await dialog.getByRole('button', { name: 'Stage Value' }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeHidden();
  await expect(page.getByText('{"accountId":9007199254740993,"user":{"name":"Grace","active":true},"tags":["sql","json"]}', { exact: true })).toBeVisible();

  const stored = await execute(request, project.id, connection.id, 'SELECT payload FROM json_docs WHERE id = 1;');
  expect(stored.rows).toEqual([['{"accountId":9007199254740993,"user":{"name":"Grace","active":true},"tags":["sql","json"]}']]);

  // Verify read-only viewing works when connection is read-only
  const roRes = await request.post(`/api/projects/${project.id}/connections`, {
    data: { connection: { ...connection, readOnly: true } },
  });
  expect(roRes.ok()).toBeTruthy();
  await chooseProject(page, project.name);
  await expect(page.getByRole('button', { name: 'Active connection' })).toContainText(connection.name);
  const roTable = await openTable(page, connection.name, 'json_docs');
  await roTable.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select All Rows' }).click();

  await page.getByRole('button', { name: 'View JSON for meta' }).first().click();
  const viewer = page.getByRole('dialog', { name: 'JSON Viewer: meta' });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByText('Read-only', { exact: true })).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Stage Value' })).toHaveCount(0);
  await viewer.getByRole('tab', { name: 'Tree' }).click();
  await expect(viewer.getByRole('tree', { name: 'JSON tree' })).toContainText('"text-col"');
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(viewer).toBeHidden();
});

test('duplicates connections and displays compact two-line connection info without expand/collapse table buttons', async ({ page, request }, testInfo) => {
  const { project, connection } = await seedProject(request, testInfo.outputPath('project'), 'Connection UX');
  const sqlServerConnRes = await request.post(`/api/projects/${project.id}/connections`, {
    data: {
      connection: {
        id: '',
        name: 'Kardevsql01',
        kind: 'SqlServer',
        environment: 'Development',
        readOnly: true,
        host: 'kardevsql01.corp',
        database: 'InvoiceReview_Test',
        sqlServerAuthMode: 'WindowsIntegrated',
      },
    },
  });
  expect(sqlServerConnRes.ok()).toBeTruthy();

  await chooseProject(page, project.name);
  await expect(page.getByRole('button', { name: 'Active connection' })).toContainText(connection.name);

  // Expand all / Collapse all tables buttons are removed
  await expect(page.getByTitle('Expand all tables')).toHaveCount(0);
  await expect(page.getByTitle('Collapse all tables')).toHaveCount(0);

  // Two-line connection row shows compact metadata (dialect, Dev, RO, endpoint)
  const sqlRow = page.getByText('Kardevsql01', { exact: true }).first().locator('../..');
  await expect(sqlRow).toContainText('SQL Server');
  await expect(sqlRow).toContainText('Dev');
  await expect(sqlRow).toContainText('RO');
  await expect(sqlRow).toContainText('kardevsql01.corp/InvoiceReview_Test');

  // Duplicate multi-DB connection via right-click context menu
  await page.getByText('Kardevsql01', { exact: true }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate Connection', exact: true }).click();
  await expect(page.getByText('Kardevsql01 (Copy)', { exact: true })).toBeVisible();

  // Duplicate via hover action button produces "(Copy 2)"
  const copyRow = page.getByText('Kardevsql01 (Copy)', { exact: true }).first().locator('../..');
  await copyRow.getByTitle('Duplicate connection').click();
  await expect(page.getByText('Kardevsql01 (Copy 2)', { exact: true })).toBeVisible();

  // Refresh button sits flush at the far right of the connection row (rightmost icon on line 1)
  const rowBox = (await sqlRow.boundingBox())!;
  const refreshBox = (await sqlRow.getByTitle('Refresh databases & schema').boundingBox())!;
  expect(rowBox.x + rowBox.width - (refreshBox.x + refreshBox.width)).toBeLessThanOrEqual(12);

  // Persists across reload
  await page.reload();
  await page.getByRole('button', { name: 'Active project' }).click();
  await page.getByRole('option', { name: project.name, exact: true }).click();
  await expect(page.getByText('Kardevsql01 (Copy)', { exact: true })).toBeVisible();
  await expect(page.getByText('Kardevsql01 (Copy 2)', { exact: true })).toBeVisible();
});
