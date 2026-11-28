-- Row-Level Security and posted-entry immutability. Run by the schema owner after db/schema.sql and
-- db/roles.sql (npm run db:migrate and the test reset both do this). Safe to run more than once.
--
-- The auth model is not Supabase Auth: the API verifies its own JWT and connects as one restricted
-- role, ledgerproof_app. So the policies below key on that role and on a per-transaction setting,
-- app.user_id, which the API sets with set_config(..., true) before it writes money rows.
-- Every other role (anon, authenticated, PUBLIC) gets no policy, so even if a grant were reopened by
-- mistake, RLS still returns no rows and refuses every write. Supabase's service_role has BYPASSRLS,
-- so RLS does not stop it: only the REVOKEs in db/roles.sql do.
-- The schema owner is not subject to these policies (no FORCE): it runs migrations, the seed and the
-- SECURITY DEFINER ledger triggers.

-- The user the current database transaction acts for, or NULL when the API has not set one.
CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE
  SET search_path = public, pg_temp AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;
REVOKE ALL ON FUNCTION app_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_id() TO ledgerproof_app;

-- True when the current app user is an admin. The role is read from users, never from the request.
CREATE OR REPLACE FUNCTION app_user_is_admin() RETURNS boolean LANGUAGE sql STABLE
  SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users WHERE id = app_user_id() AND lower(role) = 'admin')
$$;
REVOKE ALL ON FUNCTION app_user_is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_is_admin() TO ledgerproof_app;

ALTER TABLE users              ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts           ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries     ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys   ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log          ENABLE ROW LEVEL SECURITY;
ALTER TABLE revoked_tokens     ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_buckets ENABLE ROW LEVEL SECURITY;

-- The audit_logs view must check RLS as the caller, not as the view owner.
ALTER VIEW audit_logs SET (security_invoker = true);

-- Reads: the API decides who may read which rows (statements check ownership, the ledger and audit
-- views need admin or auditor), so the app role may read every row it has a SELECT grant on.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'accounts', 'transactions', 'ledger_entries', 'idempotency_keys', 'audit_log', 'revoked_tokens', 'rate_limit_buckets'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS app_read ON %I', t);
    EXECUTE format('CREATE POLICY app_read ON %I FOR SELECT TO ledgerproof_app USING (true)', t);
  END LOOP;
END
$$;

-- Money writes: only for the user the API set for this transaction, and only from that user's own account.
DROP POLICY IF EXISTS own_transactions ON transactions;
CREATE POLICY own_transactions ON transactions FOR INSERT TO ledgerproof_app
  WITH CHECK (initiated_by = app_user_id());

-- A debit leaves the actor's own account, or the vault when the actor is an admin (a deposit).
-- A credit may go to any account (the recipient of a transfer). Either way the row must belong to
-- a transaction this user started.
DROP POLICY IF EXISTS own_ledger_entries ON ledger_entries;
CREATE POLICY own_ledger_entries ON ledger_entries FOR INSERT TO ledgerproof_app
  WITH CHECK (
    EXISTS (SELECT 1 FROM transactions t WHERE t.id = transaction_id AND t.initiated_by = app_user_id())
    AND (
      lower(direction) = 'credit'
      OR EXISTS (
        SELECT 1 FROM accounts a
         WHERE a.id = account_id
           AND (a.owner_id = app_user_id() OR (a.account_type = 'system_vault' AND app_user_is_admin()))
      )
    )
  );

DROP POLICY IF EXISTS own_idempotency_keys ON idempotency_keys;
CREATE POLICY own_idempotency_keys ON idempotency_keys FOR INSERT TO ledgerproof_app
  WITH CHECK (user_id = app_user_id());

-- Non-money writes the API makes before or without a signed-in user (sign-up, login audit rows,
-- logout, rate limiting) or as an admin (KYC status changes). The column grants in roles.sql still
-- limit what can change, and the append-only triggers still apply.
DROP POLICY IF EXISTS app_insert ON users;
CREATE POLICY app_insert ON users FOR INSERT TO ledgerproof_app WITH CHECK (true);
DROP POLICY IF EXISTS app_update ON users;
CREATE POLICY app_update ON users FOR UPDATE TO ledgerproof_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS app_insert ON accounts;
CREATE POLICY app_insert ON accounts FOR INSERT TO ledgerproof_app WITH CHECK (true);
DROP POLICY IF EXISTS app_update ON accounts;
CREATE POLICY app_update ON accounts FOR UPDATE TO ledgerproof_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS app_insert ON audit_log;
CREATE POLICY app_insert ON audit_log FOR INSERT TO ledgerproof_app WITH CHECK (true);
DROP POLICY IF EXISTS app_write ON revoked_tokens;
CREATE POLICY app_write ON revoked_tokens FOR ALL TO ledgerproof_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS app_write ON rate_limit_buckets;
CREATE POLICY app_write ON rate_limit_buckets FOR ALL TO ledgerproof_app USING (true) WITH CHECK (true);

-- Posted entries are final. UPDATE, DELETE and TRUNCATE were already refused; this also refuses
-- adding rows to a transaction committed earlier (a balanced debit/credit pair would otherwise
-- pass the balance check and change a posted transaction). A row is "new" only when the current
-- database transaction created it (its xmin), so the check cannot be fooled by clocks.
-- Inside a SAVEPOINT or a plpgsql EXCEPTION block the row's xmin is the sub-transaction id, so money
-- rows must not be written there: they would be refused as already posted.
CREATE OR REPLACE FUNCTION reject_posted_transaction_change() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM transactions WHERE id = NEW.transaction_id AND xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'transaction % is already posted', NEW.transaction_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION reject_posted_transaction_change() FROM PUBLIC;

-- Named to sort before ledger_entries_apply, so the check runs before any balance moves.
DROP TRIGGER IF EXISTS ledger_entries_aa_posted_guard ON ledger_entries;
CREATE TRIGGER ledger_entries_aa_posted_guard
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_posted_transaction_change();

-- The ledger trigger fills in a transaction's amount and accounts while its entries are inserted.
-- That is the only UPDATE allowed, and only on a transaction created in the same database transaction.
CREATE OR REPLACE FUNCTION prevent_ledger_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'transactions' AND TG_OP = 'UPDATE' AND pg_trigger_depth() >= 2 THEN
    -- Nested, because OLD.id is a uuid only on transactions.
    IF EXISTS (SELECT 1 FROM transactions WHERE id = OLD.id AND xmin = pg_current_xact_id()::xid) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;
REVOKE ALL ON FUNCTION prevent_ledger_mutation() FROM PUBLIC;
