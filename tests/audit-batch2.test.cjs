// Audit batch 2 regression tests:
//  1. Weak unsalted simpleHash -> salted PBKDF2-HMAC-SHA256 + legacy migration
//  2. UTC business dates -> device-local dates
//  3. Whole-row LWW sync losing balance movements -> ledger reconciliation
//  4. Unrounded money floats in invoice totals -> roundMoney (2dp)
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
const persisted = new Map();
Module._load = function (request, parent, isMain) {
  if (request === '@react-native-async-storage/async-storage') {
    return { __esModule: true, default: {
      getItem: async (key) => (persisted.has(key) ? persisted.get(key) : null),
      setItem: async (key, value) => { persisted.set(key, value); },
      removeItem: async (key) => { persisted.delete(key); },
    } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const db = require('../.test-build/services/erp-database.js');
const sync = require('../.test-build/services/cloud-sync.js');
const passwordHash = require('../.test-build/services/password-hash.js');
const localDate = require('../.test-build/services/local-date.js');
const money = require('../.test-build/services/money.js');

// ─── 1. Password hashing ────────────────────────────────────────────

function legacySimpleHash(password) {
  let h = 0;
  for (let i = 0; i < password.length; i++) {
    h = ((h << 5) - h + password.charCodeAt(i)) | 0;
  }
  return `ph_${Math.abs(h).toString(16)}`;
}

test('hashPassword produces a salted PBKDF2 hash, never the legacy format', () => {
  const a = passwordHash.hashPassword('correct horse battery staple');
  const b = passwordHash.hashPassword('correct horse battery staple');
  assert.match(a, /^pbkdf2-sha256\$(\d+)\$[0-9a-f]+\$[0-9a-f]+$/);
  const iterations = Number(a.split('$')[1]);
  assert.ok(iterations >= 50000, `iterations ${iterations} too low`);
  assert.notEqual(a, b, 'same password must not produce the same hash (salt)');
  assert.notEqual(a, legacySimpleHash('correct horse battery staple'));
  assert.equal(passwordHash.verifyPassword('correct horse battery staple', a), true);
  assert.equal(passwordHash.verifyPassword('wrong password', a), false);
  assert.equal(passwordHash.needsRehash(a), false);
});

test('verifyPassword still accepts legacy hashes and flags them for rehash', () => {
  const legacy = legacySimpleHash('old-password');
  assert.equal(passwordHash.verifyPassword('old-password', legacy), true);
  assert.equal(passwordHash.verifyPassword('not-it', legacy), false);
  assert.equal(passwordHash.needsRehash(legacy), true);
  assert.equal(passwordHash.verifyPassword('x', 'garbage'), false);
  assert.equal(passwordHash.verifyPassword('x', ''), false);
});

test('PBKDF2-HMAC-SHA256 matches the published test vector', () => {
  // RFC 7914 vector: P="password", S="salt", c=1, dkLen=32
  const dk = passwordHash.pbkdf2Sha256Hex('password', '73616c74', 1);
  assert.equal(dk, '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b');
});

test('setup + login use PBKDF2, and a legacy hash migrates on login', async () => {
  await db.databaseReady;
  if (!db.isSetupDone()) {
    db.completeSetup({
      pharmacy_name: 'Audit Pharmacy', owner_name: 'Owner', currency: 'ريال يمني',
      currency_symbol: 'ر.ي', admin_username: 'admin', admin_password: 's3cret-admin',
      opening_cash: 0,
    });
  }
  const admin = db.getUsers().find(u => u.username === 'admin');
  assert.ok(admin, 'admin user exists');
  assert.match(admin.password_hash, /^pbkdf2-sha256\$/);
  assert.equal(db.authenticateUser('admin', 's3cret-admin').success, true);
  assert.equal(db.authenticateUser('admin', 'wrong').success, false);

  // Simulate a pre-fix account: legacy hash in the store.
  admin.password_hash = legacySimpleHash('s3cret-admin');
  assert.equal(db.authenticateUser('admin', 'wrong').success, false);
  assert.equal(admin.password_hash, legacySimpleHash('s3cret-admin'),
    'failed login must not migrate');
  assert.equal(db.authenticateUser('admin', 's3cret-admin').success, true);
  assert.match(admin.password_hash, /^pbkdf2-sha256\$/,
    'successful legacy login upgrades the stored hash');
  assert.equal(db.authenticateUser('admin', 's3cret-admin').success, true);
});

// ─── 2. Local dates ─────────────────────────────────────────────────

test('formatLocalDate uses the device-local calendar day, not UTC', () => {
  // 00:30 local on Jan 1: in Asia/Aden (UTC+3) this is Dec 31 in UTC.
  assert.equal(localDate.formatLocalDate(new Date(2026, 0, 1, 0, 30)), '2026-01-01');
  assert.equal(localDate.formatLocalDate(new Date(2026, 11, 31, 23, 30)), '2026-12-31');
  assert.equal(localDate.getTodayLocal(new Date(2026, 0, 1, 0, 30)), '2026-01-01');
});

test('getLocalDateRange month/week/yesterday boundaries are local', () => {
  const now = new Date(2026, 0, 1, 0, 30); // local Jan 1, 00:30
  assert.deepEqual(localDate.getLocalDateRange('today', now),
    { from: '2026-01-01', to: '2026-01-01' });
  assert.deepEqual(localDate.getLocalDateRange('yesterday', now),
    { from: '2025-12-31', to: '2025-12-31' });
  assert.deepEqual(localDate.getLocalDateRange('month', now),
    { from: '2026-01-01', to: '2026-01-01' });
  assert.deepEqual(localDate.getLocalDateRange('week', now),
    { from: '2025-12-26', to: '2026-01-01' });
  const mid = new Date(2026, 5, 15, 12, 0);
  assert.deepEqual(localDate.getLocalDateRange('month', mid),
    { from: '2026-06-01', to: '2026-06-15' });
  assert.deepEqual(localDate.getLocalDateRange('year', mid),
    { from: '2026-01-01', to: '2026-06-15' });
});

test('erp getToday agrees with the local calendar day', () => {
  assert.equal(db.getToday(), localDate.formatLocalDate(new Date()));
});

// ─── 4. Money rounding ──────────────────────────────────────────────

test('roundMoney removes binary float artifacts at 2dp', () => {
  assert.equal(money.roundMoney(0.1 + 0.2), 0.3);
  assert.equal(money.roundMoney(3 * 0.1), 0.3);
  assert.equal(money.roundMoney(19.99 * 3), 59.97);
  assert.equal(money.roundMoney(-0.1 - 0.2), -0.3);
  assert.equal(money.roundMoney(100), 100);
  assert.equal(money.roundMoney(0.004), 0);
  assert.equal(money.roundMoney(Number.NaN), 0);
});

function makeProduct(name, sellingPrice) {
  return db.addProduct({
    barcode: null, internal_code: null, trade_name: name, generic_name: null,
    active_ingredient: null, strength: null, dosage_form: null, manufacturer: null,
    category: null, prescription_required: false, controlled: false,
    inventory_unit: 'Tablet', minimum_stock: 0, reorder_level: 0,
    selling_price: sellingPrice, default_purchase_price: 0.05, active: true, notes: null,
  });
}

function configureUnits(productId) {
  return db.replaceProductUnits(productId, [
    { unit_name: 'Tablet', conversion_factor: 1, parent_unit_name: null, quantity_per_parent: 1,
      sale_price: null, purchase_price: null, is_purchase_default: true, is_sale_default: true },
  ]);
}

test('sale invoice totals are rounded to 2dp (no float artifacts stored)', async () => {
  await db.databaseReady;
  const product = makeProduct('Rounding sale product', 0.1);
  configureUnits(product.id);
  const purchase = db.createPurchase({
    supplier_id: null, date: '2026-10-07',
    items: [{ product_id: product.id, batch_number: 'R1', expiry_date: '2028-01-01',
      unit: 'Tablet', quantity: 100, purchase_price: 0.07, free_quantity: 0, discount: 0 }],
    discount: 0, amount_paid: 0,
  });
  assert.equal(purchase.success, true, purchase.error);
  // 100 * 0.07 = 7.000000000000001 unrounded
  assert.equal(purchase.purchase.subtotal, 7);
  assert.equal(purchase.purchase.total, 7);
  assert.equal(purchase.purchase.remaining, 7);

  const customer = db.addCustomer({ name: 'Rounding customer', opening_balance: 0 });
  const sale = db.createSale({
    sale_type: 'credit', customer_id: customer.id, date: '2026-10-07',
    items: [{ product_id: product.id, unit: 'Tablet', quantity: 3, unit_price: 0.1, discount: 0 }],
    discount: 0, amount_paid: 0.1,
  });
  assert.equal(sale.success, true, sale.error);
  assert.equal(sale.sale.subtotal, 0.3);
  assert.equal(sale.sale.total, 0.3);
  assert.equal(sale.sale.remaining, 0.2);
  assert.equal(db.getCustomer(customer.id).balance, 0.2);
  const items = db.getSaleItems(sale.sale.id);
  assert.equal(items[0].line_total, 0.3);
});

// ─── 3. Sync balance merge ──────────────────────────────────────────

class FakeQuery {
  constructor(client, table) {
    this.client = client; this.table = table; this.filters = [];
    this.orderBy = null; this.limitN = null; this.selectCols = '*'; this.pendingUpdate = null;
  }
  select(cols = '*') { this.selectCols = cols; return this; }
  eq(col, val) { this.filters.push(r => r[col] === val); return this; }
  in(col, vals) { this.filters.push(r => vals.includes(r[col])); return this; }
  gt(col, val) { this.filters.push(r => String(r[col] ?? '') > String(val)); return this; }
  order(col, opts = {}) { this.orderBy = { col, asc: opts.ascending !== false }; return this; }
  limit(n) { this.limitN = n; return this; }
  _rows() { return this.client.tables[this.table] ? [...this.client.tables[this.table]] : []; }
  _run() {
    let rows = this._rows();
    if (this.pendingUpdate) {
      for (const row of rows) if (this.filters.every(f => f(row))) Object.assign(row, this.pendingUpdate);
    }
    rows = rows.filter(r => this.filters.every(f => f(r)));
    if (this.orderBy) {
      const { col, asc } = this.orderBy;
      rows.sort((a, b) => (asc ? String(a[col] ?? '').localeCompare(String(b[col] ?? ''))
        : String(b[col] ?? '').localeCompare(String(a[col] ?? ''))));
    }
    if (this.limitN !== null) rows = rows.slice(0, this.limitN);
    if (this.selectCols && this.selectCols !== '*') {
      const cols = this.selectCols.split(',').map(s => s.trim());
      rows = rows.map(r => { const out = {}; for (const c of cols) out[c] = r[c]; return out; });
    }
    return rows;
  }
  async maybeSingle() { const rows = this._run(); return { data: rows[0] ?? null, error: null }; }
  async upsert(rows) {
    const table = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    for (const row of rows) {
      const stored = { ...row };
      if (!stored.id) stored.id = `remote-${stored.client_id}`;
      const i = table.findIndex(r => r.client_id === stored.client_id);
      if (i >= 0) table[i] = { ...table[i], ...stored }; else table.push(stored);
    }
    return { data: rows, error: null };
  }
  update(values) { this.pendingUpdate = values; return this; }
  then(onFulfilled, onRejected) {
    return Promise.resolve({ data: this._run(), error: null }).then(onFulfilled, onRejected);
  }
}

function makeFakeClient() {
  const client = {
    tables: {},
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-1' } } } }) },
    from(table) { return new FakeQuery(client, table); },
  };
  client.tables.pharmacy_profiles = [{ id: 'user-1', pharmacy_id: 'pharm-1' }];
  return client;
}

test('sync pull preserves both devices balance movements (no LWW balance loss)', async () => {
  await db.databaseReady;
  const client = makeFakeClient();
  // Local device: customer with opening balance 100 (ledger tx +100).
  const customer = db.addCustomer({ name: 'Merge customer', opening_balance: 100 });
  await db.flushDatabaseWrites();
  const first = await sync.syncNow({ client });
  assert.deepEqual(first.errors, []);
  assert.equal(db.getPendingSyncCount(), 0);

  // Other device, offline at the same time, recorded a +50 movement:
  // its customer row (balance 150, newer) and its ledger tx reach the server.
  // Meanwhile this device recorded a -30 payment locally (balance 70) but
  // has not synced yet when the pull happens... push runs first, so make
  // the remote customer row newer than the local payment write.
  db.recordCustomerPayment(customer.id, 30);
  await db.flushDatabaseWrites();
  assert.equal(db.getCustomer(customer.id).balance, 70);

  const remoteCustomer = client.tables.customers.find(r => r.client_id === customer.syncId);
  assert.ok(remoteCustomer);
  remoteCustomer.balance = 150;
  remoteCustomer.updated_at = '2999-01-01T00:00:00.000Z';
  remoteCustomer.device_id = 'other-device';
  client.tables.customer_transactions = client.tables.customer_transactions || [];
  client.tables.customer_transactions.push({
    id: 'remote-tx-1', client_id: 'other-device-tx-1', pharmacy_id: 'pharm-1',
    customer_client_id: customer.syncId, type: 'adjustment', amount: 50,
    balance_after: 150, reference_id: null, note: 'حركة من جهاز آخر',
    date: '2026-10-07', created_at: '2999-01-01T00:00:00.000Z',
    updated_at: '2999-01-01T00:00:00.000Z', device_id: 'other-device', deleted_at: null,
  });

  const result = await sync.syncNow({ client });
  assert.deepEqual(result.errors, []);
  // Ledger now holds +100 (opening) -30 (local payment) +50 (remote) = 120.
  // Whole-row LWW alone would leave 150 (remote row) and lose the -30.
  assert.equal(db.getCustomer(customer.id).balance, 120);
  const amounts = db.getCustomerTransactions(customer.id).map(t => t.amount).sort((a, b) => a - b);
  assert.deepEqual(amounts, [-30, 50, 100]);
});

test('mergeBalance three-way semantics', () => {
  assert.equal(sync.mergeBalance(70, 150, 100), 120);
  assert.equal(sync.mergeBalance(70, 100, 100), null, 'only local moved');
  assert.equal(sync.mergeBalance(100, 150, 100), null, 'only remote moved');
  assert.equal(sync.mergeBalance(70, 150, null), null, 'no base yet');
  assert.equal(sync.mergeBalance(150, 150, 100), null, 'same result both sides');
  assert.equal(sync.mergeBalance(0.1 + 0.2, 0.5, 0.1), 0.7);
});

test('supplier ledger is complete: partial purchase payment is recorded', async () => {
  await db.databaseReady;
  const product = makeProduct('Ledger purchase product', 10);
  configureUnits(product.id);
  const supplier = db.addSupplier({ name: 'Ledger supplier', opening_balance: 0 });
  const purchase = db.createPurchase({
    supplier_id: supplier.id, date: '2026-10-07',
    items: [{ product_id: product.id, batch_number: 'L1', expiry_date: '2028-01-01',
      unit: 'Tablet', quantity: 10, purchase_price: 10, free_quantity: 0, discount: 0 }],
    discount: 0, amount_paid: 40,
  });
  assert.equal(purchase.success, true, purchase.error);
  assert.equal(db.getSupplier(supplier.id).balance, 60);
  const ledgerSum = db.getSupplierTransactions(supplier.id)
    .reduce((sum, t) => sum + t.amount, 0);
  assert.equal(ledgerSum, 60, 'ledger movements must sum to the balance');
});
