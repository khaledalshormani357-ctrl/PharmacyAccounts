-- Pharmacy Accounts — Batch 1 audit repairs: role-based RLS, append-only
-- audit log, admin-only membership.
-- ============================================================================
-- Apply MANUALLY (يدويًا) in Supabase Dashboard > SQL Editor, AFTER 001-006.
-- This file is NOT applied automatically by the app or by CI, and creating it
-- changed no live database. Review, back up, then apply deliberately.
--
-- What changes:
-- 1. Every `*_member_all ... FOR ALL` policy (001 products/product_units,
--    006 sync tables) is replaced by:
--      SELECT  — any active member of the same pharmacy. Read stays
--                member-scoped on purpose: offline-first sync pulls a full
--                local replica, so per-domain read gates would break sync
--                for e.g. a cashier's device. This is a documented residual:
--                a member can still READ all pharmacy data via the API.
--      INSERT/UPDATE — same pharmacy AND a domain permission (below).
--      DELETE  — no policy and DELETE/TRUNCATE revoked for authenticated:
--                hard delete is denied; sync soft-deletes via UPDATE
--                (deleted_at), which the UPDATE policy governs.
-- 2. Permission ids now match the app model (services/employee-permissions.ts).
--    005 used different ids that the app
--    never emits, so its function could not gate anything real. Role defaults
--    below mirror DEFAULTS in that file for the roles that exist in the
--    pharmacy_role enum (ADMIN, PHARMACIST, CASHIER, STOREKEEPER, ACCOUNTANT;
--    the app-only MANAGER role has no DB counterpart yet). A boolean override
--    in pharmacy_profiles.permissions wins over the role default, exactly as
--    getEffectivePermissions() does locally — but note the override must be
--    set on the Supabase profile by an admin; local-only overrides do not
--    reach the server. System admins (005) pass the permission check, but the
--    operational policies below stay pharmacy-scoped
--    (pharmacy_id = current_pharmacy_id()): a system admin with no profile
--    in a pharmacy gets NO operational data access there. Cross-tenant
--    membership/pharmacy management remains as 005 defined it.
--    Consequence to expect after applying: a device whose signed-in user
--    lacks a domain permission will get RLS errors pushing rows of that
--    domain; the sync outbox keeps them and reports the error instead of
--    silently succeeding. That is the gate working, not data loss.
-- 3. audit_logs becomes append-only for authenticated users: INSERT + SELECT
--    policies only, plus immutability triggers. UPDATE attempts by
--    authenticated (including the sync upsert's ON CONFLICT DO UPDATE path
--    and soft-delete stamps) are silently turned into no-ops so re-pushing
--    an existing audit row does not wedge the outbox, while the stored row
--    can never be altered or hidden (deleted_at included). DELETE by
--    authenticated/anon/service_role raises. Deliberate maintenance as the
--    database owner (SQL Editor) can still update/delete, e.g. retention.
-- 4. Membership is no longer created from self-signup metadata. The
--    handle_new_auth_user trigger that trusted a pharmacy_id supplied in
--    raw_user_meta_data is dropped: a self-registered account now gets NO
--    pharmacy profile and therefore no data access (current_pharmacy_id()
--    is null). An admin creates the Auth user (Dashboard invite) and then
--    inserts the pharmacy_profiles row (profiles_admin_insert, 005), or a
--    system admin does. ALSO disable self-registration in the Dashboard
--    (Authentication > Providers > Email > "Allow new users to sign up" off)
--    — that setting lives outside SQL and this file cannot change it.
--
-- Declared residuals (verified, not hidden):
-- - RLS gates domains, not columns/transitions: a sales.create holder can
--   UPDATE a sale's total/cancelled/deleted_at directly via the API without
--   sales.cancel. Column/transition guards are a later batch.
-- - audit_logs INSERT attribution is not bound to auth.uid() (user_id is a
--   local numeric id): an active member can forge an audit row naming
--   another user. Binding needs an auth_user_id column + WITH CHECK.
-- - audit_logs SELECT is member-wide (sync pulls it to every device), not
--   gated on system.audit.
begin;
-- ============================================================================

-- ─── Permission function aligned with the app model ────────────────────────
create or replace function public.current_user_has_pharmacy_permission(p_permission text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
    when public.is_system_admin() then true
    else coalesce((
      select case
        when jsonb_typeof(p.permissions -> p_permission) = 'boolean'
          then (p.permissions ->> p_permission)::boolean
        else case p.role
          when 'ADMIN' then p_permission in (
            'sales.view','sales.create','sales.print','sales.return','sales.cancel',
            'purchases.view','purchases.create','purchases.return',
            'suppliers.manage','suppliers.pay','inventory.view','inventory.edit',
            'inventory.adjust','inventory.opening','inventory.samples',
            'inventory.expiry','customers.view','customers.manage',
            'customers.collect','customers.credit','finance.reports',
            'finance.profit','finance.cash','system.users','system.settings',
            'system.backup','system.audit')
          when 'PHARMACIST' then p_permission in (
            'sales.view','sales.create','sales.print','sales.return',
            'purchases.view','purchases.create','purchases.return',
            'suppliers.manage','inventory.view','inventory.edit',
            'inventory.adjust','inventory.opening','inventory.samples',
            'inventory.expiry','customers.view','customers.manage',
            'customers.collect','customers.credit','finance.reports')
          when 'CASHIER' then p_permission in (
            'sales.view','sales.create','sales.print','customers.view',
            'customers.collect','finance.cash')
          when 'STOREKEEPER' then p_permission in (
            'inventory.view','inventory.adjust','inventory.opening',
            'inventory.samples','inventory.expiry','purchases.view')
          when 'ACCOUNTANT' then p_permission in (
            'sales.view','sales.print','purchases.view','suppliers.manage',
            'suppliers.pay','customers.view','customers.collect',
            'finance.reports','finance.profit','finance.cash','system.audit')
          else false
        end
      end
      from public.pharmacy_profiles as p
      where p.id = auth.uid() and p.active = true
      limit 1
    ), false)
  end;
$$;
revoke all on function public.current_user_has_pharmacy_permission(text) from public, anon;
grant execute on function public.current_user_has_pharmacy_permission(text) to authenticated;

create or replace function public.current_user_has_any_pharmacy_permission(p_permissions text[])
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from unnest(p_permissions) as perm
    where public.current_user_has_pharmacy_permission(perm)
  );
$$;
revoke all on function public.current_user_has_any_pharmacy_permission(text[]) from public, anon;
grant execute on function public.current_user_has_any_pharmacy_permission(text[]) to authenticated;

-- ─── Operational tables: member SELECT, permission-gated writes ───────────

drop policy if exists products_member_all on public.products;
drop policy if exists products_member_select on public.products;
create policy products_member_select on public.products for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists products_write_insert on public.products;
create policy products_write_insert on public.products for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']));
drop policy if exists products_write_update on public.products;
create policy products_write_update on public.products for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']));
revoke delete, truncate on table public.products from authenticated;
revoke all on table public.products from anon;

drop policy if exists product_units_member_all on public.product_units;
drop policy if exists product_units_member_select on public.product_units;
create policy product_units_member_select on public.product_units for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists product_units_write_insert on public.product_units;
create policy product_units_write_insert on public.product_units for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']));
drop policy if exists product_units_write_update on public.product_units;
create policy product_units_write_update on public.product_units for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.edit']));
revoke delete, truncate on table public.product_units from authenticated;
revoke all on table public.product_units from anon;

drop policy if exists batches_member_all on public.batches;
drop policy if exists batches_member_select on public.batches;
create policy batches_member_select on public.batches for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists batches_write_insert on public.batches;
create policy batches_write_insert on public.batches for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','purchases.create','sales.create','sales.return','purchases.return']));
drop policy if exists batches_write_update on public.batches;
create policy batches_write_update on public.batches for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','purchases.create','sales.create','sales.return','purchases.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','purchases.create','sales.create','sales.return','purchases.return']));
revoke delete, truncate on table public.batches from authenticated;
revoke all on table public.batches from anon;

drop policy if exists stock_movements_member_all on public.stock_movements;
drop policy if exists stock_movements_member_select on public.stock_movements;
create policy stock_movements_member_select on public.stock_movements for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists stock_movements_write_insert on public.stock_movements;
create policy stock_movements_write_insert on public.stock_movements for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','sales.create','purchases.create','sales.return','purchases.return']));
drop policy if exists stock_movements_write_update on public.stock_movements;
create policy stock_movements_write_update on public.stock_movements for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','sales.create','purchases.create','sales.return','purchases.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['inventory.adjust','sales.create','purchases.create','sales.return','purchases.return']));
revoke delete, truncate on table public.stock_movements from authenticated;
revoke all on table public.stock_movements from anon;

drop policy if exists sales_member_all on public.sales;
drop policy if exists sales_member_select on public.sales;
create policy sales_member_select on public.sales for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists sales_write_insert on public.sales;
create policy sales_write_insert on public.sales for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create']));
drop policy if exists sales_write_update on public.sales;
create policy sales_write_update on public.sales for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']));
revoke delete, truncate on table public.sales from authenticated;
revoke all on table public.sales from anon;

drop policy if exists sale_items_member_all on public.sale_items;
drop policy if exists sale_items_member_select on public.sale_items;
create policy sale_items_member_select on public.sale_items for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists sale_items_write_insert on public.sale_items;
create policy sale_items_write_insert on public.sale_items for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create']));
drop policy if exists sale_items_write_update on public.sale_items;
create policy sale_items_write_update on public.sale_items for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']));
revoke delete, truncate on table public.sale_items from authenticated;
revoke all on table public.sale_items from anon;

drop policy if exists sale_batch_allocations_member_all on public.sale_batch_allocations;
drop policy if exists sale_batch_allocations_member_select on public.sale_batch_allocations;
create policy sale_batch_allocations_member_select on public.sale_batch_allocations for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists sale_batch_allocations_write_insert on public.sale_batch_allocations;
create policy sale_batch_allocations_write_insert on public.sale_batch_allocations for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create']));
drop policy if exists sale_batch_allocations_write_update on public.sale_batch_allocations;
create policy sale_batch_allocations_write_update on public.sale_batch_allocations for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','sales.cancel','sales.return']));
revoke delete, truncate on table public.sale_batch_allocations from authenticated;
revoke all on table public.sale_batch_allocations from anon;

drop policy if exists sale_payments_member_all on public.sale_payments;
drop policy if exists sale_payments_member_select on public.sale_payments;
create policy sale_payments_member_select on public.sale_payments for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists sale_payments_write_insert on public.sale_payments;
create policy sale_payments_write_insert on public.sale_payments for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','customers.collect']));
drop policy if exists sale_payments_write_update on public.sale_payments;
create policy sale_payments_write_update on public.sale_payments for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','customers.collect']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','customers.collect']));
revoke delete, truncate on table public.sale_payments from authenticated;
revoke all on table public.sale_payments from anon;

drop policy if exists sale_returns_member_all on public.sale_returns;
drop policy if exists sale_returns_member_select on public.sale_returns;
create policy sale_returns_member_select on public.sale_returns for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists sale_returns_write_insert on public.sale_returns;
create policy sale_returns_write_insert on public.sale_returns for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.return']));
drop policy if exists sale_returns_write_update on public.sale_returns;
create policy sale_returns_write_update on public.sale_returns for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.return']));
revoke delete, truncate on table public.sale_returns from authenticated;
revoke all on table public.sale_returns from anon;

drop policy if exists purchases_member_all on public.purchases;
drop policy if exists purchases_member_select on public.purchases;
create policy purchases_member_select on public.purchases for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists purchases_write_insert on public.purchases;
create policy purchases_write_insert on public.purchases for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create']));
drop policy if exists purchases_write_update on public.purchases;
create policy purchases_write_update on public.purchases for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create','purchases.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create','purchases.return']));
revoke delete, truncate on table public.purchases from authenticated;
revoke all on table public.purchases from anon;

drop policy if exists purchase_items_member_all on public.purchase_items;
drop policy if exists purchase_items_member_select on public.purchase_items;
create policy purchase_items_member_select on public.purchase_items for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists purchase_items_write_insert on public.purchase_items;
create policy purchase_items_write_insert on public.purchase_items for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create']));
drop policy if exists purchase_items_write_update on public.purchase_items;
create policy purchase_items_write_update on public.purchase_items for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create','purchases.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.create','purchases.return']));
revoke delete, truncate on table public.purchase_items from authenticated;
revoke all on table public.purchase_items from anon;

drop policy if exists purchase_returns_member_all on public.purchase_returns;
drop policy if exists purchase_returns_member_select on public.purchase_returns;
create policy purchase_returns_member_select on public.purchase_returns for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists purchase_returns_write_insert on public.purchase_returns;
create policy purchase_returns_write_insert on public.purchase_returns for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.return']));
drop policy if exists purchase_returns_write_update on public.purchase_returns;
create policy purchase_returns_write_update on public.purchase_returns for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.return']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['purchases.return']));
revoke delete, truncate on table public.purchase_returns from authenticated;
revoke all on table public.purchase_returns from anon;

drop policy if exists customers_member_all on public.customers;
drop policy if exists customers_member_select on public.customers;
create policy customers_member_select on public.customers for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists customers_write_insert on public.customers;
create policy customers_write_insert on public.customers for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.manage','sales.create']));
drop policy if exists customers_write_update on public.customers;
create policy customers_write_update on public.customers for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.manage','customers.collect','sales.create']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.manage','customers.collect','sales.create']));
revoke delete, truncate on table public.customers from authenticated;
revoke all on table public.customers from anon;

drop policy if exists customer_transactions_member_all on public.customer_transactions;
drop policy if exists customer_transactions_member_select on public.customer_transactions;
create policy customer_transactions_member_select on public.customer_transactions for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists customer_transactions_write_insert on public.customer_transactions;
create policy customer_transactions_write_insert on public.customer_transactions for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.collect','sales.create']));
drop policy if exists customer_transactions_write_update on public.customer_transactions;
create policy customer_transactions_write_update on public.customer_transactions for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.collect','sales.create']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['customers.collect','sales.create']));
revoke delete, truncate on table public.customer_transactions from authenticated;
revoke all on table public.customer_transactions from anon;

drop policy if exists suppliers_member_all on public.suppliers;
drop policy if exists suppliers_member_select on public.suppliers;
create policy suppliers_member_select on public.suppliers for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists suppliers_write_insert on public.suppliers;
create policy suppliers_write_insert on public.suppliers for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.manage','purchases.create']));
drop policy if exists suppliers_write_update on public.suppliers;
-- UPDATE also allows purchases.create: sync pushes suppliers via upsert, and
-- a purchases.create holder who may INSERT a supplier (above) must be able
-- to re-push the same row through the ON CONFLICT DO UPDATE path, or the
-- whole sync batch is rejected by RLS.
create policy suppliers_write_update on public.suppliers for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.manage','purchases.create']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.manage','purchases.create']));
revoke delete, truncate on table public.suppliers from authenticated;
revoke all on table public.suppliers from anon;

drop policy if exists supplier_transactions_member_all on public.supplier_transactions;
drop policy if exists supplier_transactions_member_select on public.supplier_transactions;
create policy supplier_transactions_member_select on public.supplier_transactions for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists supplier_transactions_write_insert on public.supplier_transactions;
create policy supplier_transactions_write_insert on public.supplier_transactions for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.pay','purchases.create']));
drop policy if exists supplier_transactions_write_update on public.supplier_transactions;
create policy supplier_transactions_write_update on public.supplier_transactions for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.pay','purchases.create']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['suppliers.pay','purchases.create']));
revoke delete, truncate on table public.supplier_transactions from authenticated;
revoke all on table public.supplier_transactions from anon;

drop policy if exists cash_transactions_member_all on public.cash_transactions;
drop policy if exists cash_transactions_member_select on public.cash_transactions;
create policy cash_transactions_member_select on public.cash_transactions for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists cash_transactions_write_insert on public.cash_transactions;
create policy cash_transactions_write_insert on public.cash_transactions for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash','sales.create','customers.collect','suppliers.pay']));
drop policy if exists cash_transactions_write_update on public.cash_transactions;
create policy cash_transactions_write_update on public.cash_transactions for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash','sales.create','customers.collect','suppliers.pay']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash','sales.create','customers.collect','suppliers.pay']));
revoke delete, truncate on table public.cash_transactions from authenticated;
revoke all on table public.cash_transactions from anon;

drop policy if exists shifts_member_all on public.shifts;
drop policy if exists shifts_member_select on public.shifts;
create policy shifts_member_select on public.shifts for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists shifts_write_insert on public.shifts;
create policy shifts_write_insert on public.shifts for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','finance.cash']));
drop policy if exists shifts_write_update on public.shifts;
create policy shifts_write_update on public.shifts for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','finance.cash']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['sales.create','finance.cash']));
revoke delete, truncate on table public.shifts from authenticated;
revoke all on table public.shifts from anon;

drop policy if exists expenses_member_all on public.expenses;
drop policy if exists expenses_member_select on public.expenses;
create policy expenses_member_select on public.expenses for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists expenses_write_insert on public.expenses;
create policy expenses_write_insert on public.expenses for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash']));
drop policy if exists expenses_write_update on public.expenses;
create policy expenses_write_update on public.expenses for update to authenticated
using (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash']))
with check (pharmacy_id = public.current_pharmacy_id()
  and public.current_user_has_any_pharmacy_permission(array['finance.cash']));
revoke delete, truncate on table public.expenses from authenticated;
revoke all on table public.expenses from anon;

-- ─── audit_logs: append-only ───────────────────────────────────────────────
drop policy if exists audit_logs_member_all on public.audit_logs;
drop policy if exists audit_logs_member_select on public.audit_logs;
create policy audit_logs_member_select on public.audit_logs for select to authenticated
using (pharmacy_id = public.current_pharmacy_id());
drop policy if exists audit_logs_member_insert on public.audit_logs;
create policy audit_logs_member_insert on public.audit_logs for insert to authenticated
with check (pharmacy_id = public.current_pharmacy_id());
-- No DELETE policy: with RLS enabled that already denies DELETE for
-- authenticated. An UPDATE policy exists only because the sync upsert
-- (INSERT ... ON CONFLICT DO UPDATE) is rejected by RLS without one; the
-- immutability trigger below turns every authenticated UPDATE into a
-- no-op, so the stored audit row simply never changes.
drop policy if exists audit_logs_member_update_noop on public.audit_logs;
create policy audit_logs_member_update_noop on public.audit_logs for update to authenticated
using (pharmacy_id = public.current_pharmacy_id())
with check (pharmacy_id = public.current_pharmacy_id());
revoke delete, truncate on table public.audit_logs from authenticated;
revoke all on table public.audit_logs from anon;

create or replace function public.audit_logs_immutable_update()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- Invoker (not SECURITY DEFINER) on purpose: current_user must be the
  -- API role ('authenticated'), not the function owner.
  if current_user in ('authenticated', 'anon', 'service_role') then
    return null; -- silently skip: audit history cannot be altered or hidden
  end if;
  return new; -- database-owner maintenance only
end;
$$;
revoke all on function public.audit_logs_immutable_update() from public, anon, authenticated;

drop trigger if exists audit_logs_no_update on public.audit_logs;
create trigger audit_logs_no_update
before update on public.audit_logs
for each row execute function public.audit_logs_immutable_update();

create or replace function public.audit_logs_immutable_delete()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon', 'service_role') then
    raise exception 'audit_logs is append-only: DELETE is not permitted';
  end if;
  return old; -- database-owner maintenance only
end;
$$;
revoke all on function public.audit_logs_immutable_delete() from public, anon, authenticated;

drop trigger if exists audit_logs_no_delete on public.audit_logs;
create trigger audit_logs_no_delete
before delete on public.audit_logs
for each row execute function public.audit_logs_immutable_delete();

-- ─── Membership: admin-created only, never from signup metadata ───────────
drop trigger if exists on_auth_user_created on auth.users;
drop function if exists public.handle_new_auth_user();
-- New Auth users now have no pharmacy_profiles row until an admin inserts
-- one, so current_pharmacy_id() is null and every policy above denies them.
-- Remember the Dashboard step this file cannot do: disable
-- "Allow new users to sign up" under Authentication > Providers > Email.

commit;
