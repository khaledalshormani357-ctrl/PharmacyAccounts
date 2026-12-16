// Static acceptance checks for supabase/007_rls_role_based_audit_membership.sql
// (batch 1 of the audit repairs). These assert the migration's shape; they do
// not execute PostgreSQL. Live RLS behaviour still needs a staging project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sqlPath = path.join(__dirname, '../supabase/007_rls_role_based_audit_membership.sql');
const sql = fs.existsSync(sqlPath) ? fs.readFileSync(sqlPath, 'utf8') : '';
const lower = sql.toLowerCase();

const WRITE_TABLES = [
  'products', 'product_units', 'batches', 'stock_movements',
  'sales', 'sale_items', 'sale_batch_allocations', 'sale_payments', 'sale_returns',
  'purchases', 'purchase_items', 'purchase_returns',
  'customers', 'customer_transactions', 'suppliers', 'supplier_transactions',
  'cash_transactions', 'shifts', 'expenses',
];

test('007 exists and removes every member_all FOR ALL policy', () => {
  assert.ok(sql.length > 0, '007 migration file missing');
  for (const table of [...WRITE_TABLES, 'audit_logs']) {
    assert.match(lower, new RegExp(`drop policy if exists ${table}_member_all on public\\.${table}`),
      `007 must drop ${table}_member_all`);
  }
  assert.doesNotMatch(lower, /for all to authenticated/,
    'no FOR ALL policy may remain in 007');
});

test('every operational table gets member SELECT plus permission-gated INSERT/UPDATE, no DELETE policy', () => {
  for (const table of WRITE_TABLES) {
    assert.match(lower, new RegExp(`create policy ${table}_member_select on public\\.${table} for select`),
      `${table} select policy`);
    assert.match(lower, new RegExp(`create policy ${table}_write_insert on public\\.${table} for insert`),
      `${table} insert policy`);
    assert.match(lower, new RegExp(`create policy ${table}_write_update on public\\.${table} for update`),
      `${table} update policy`);
    assert.doesNotMatch(lower, new RegExp(`create policy \\w+ on public\\.${table} for delete`),
      `${table} must have no DELETE policy (soft-delete via UPDATE only)`);
  }
  // Write policies are permission-gated, not merely membership-gated.
  assert.match(lower, /current_user_has_any_pharmacy_permission/);
});

test('permission ids match the app model, not the old 005 ids', () => {
  for (const id of ['sales.create', 'sales.return', 'purchases.create', 'purchases.return',
    'inventory.edit', 'inventory.adjust', 'customers.manage', 'customers.collect',
    'suppliers.manage', 'suppliers.pay', 'finance.cash']) {
    assert.ok(sql.includes(`'${id}'`), `missing permission id ${id}`);
  }
  for (const stale of ['dashboard.view', 'cashbox.view', 'expenses.manage']) {
    assert.ok(!sql.includes(`'${stale}'`), `stale 005 permission id ${stale} must not be used`);
  }
});

test('audit_logs is append-only: member INSERT/SELECT, immutability trigger, no DELETE', () => {
  assert.match(lower, /create policy audit_logs_member_select on public\.audit_logs for select/);
  assert.match(lower, /create policy audit_logs_member_insert on public\.audit_logs for insert/);
  assert.doesNotMatch(lower, /create policy \w+ on public\.audit_logs for delete/);
  assert.match(lower, /before update on public\.audit_logs/);
  assert.match(lower, /before delete on public\.audit_logs/);
});

test('membership is no longer created from self-signup metadata', () => {
  assert.doesNotMatch(lower, /raw_user_meta_data->>'pharmacy_id'/,
    '007 must not read pharmacy_id from user metadata');
  assert.match(lower, /drop trigger if exists on_auth_user_created on auth\.users/);
});

test('migration is explicit that it is not applied automatically', () => {
  assert.match(sql, /NOT applied|لا يُطبَّق|يدويًا|manually/i);
});

test('audit immutability covers service_role on UPDATE as well as DELETE', () => {
  const occurrences = lower.match(/current_user in \('authenticated', 'anon', 'service_role'\)/g) || [];
  assert.equal(occurrences.length, 2,
    'both audit triggers must block service_role, not only DELETE');
});

test('pharmacy ADMIN does not pass unknown/system permission ids', () => {
  assert.doesNotMatch(lower, /when 'admin' then true/,
    'ADMIN must be limited to the app permission ids (005 excluded system_admin.manage)');
  assert.ok(sql.includes("'system.audit'"), 'known app ids listed for ADMIN');
  assert.ok(!sql.includes("'system_admin.manage'"),
    'system_admin.manage must never be granted by the pharmacy permission function');
});

test('suppliers UPDATE accepts purchases.create so sync upsert re-push works', () => {
  assert.match(lower,
    /create policy suppliers_write_update[\s\S]*?array\['suppliers\.manage','purchases\.create'\]/,
    'insert/update permission asymmetry breaks ON CONFLICT DO UPDATE sync batches');
});

test('migration is transactional and declares its residuals', () => {
  assert.match(lower, /\nbegin;/);
  assert.match(lower, /\ncommit;/);
  assert.match(sql, /Declared residuals/);
});
