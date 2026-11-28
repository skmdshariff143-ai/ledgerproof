import { test } from "node:test";
import assert from "node:assert/strict";
import { accountOf, appPool, pool, useSeededServer, vaultId } from "./helpers.js";

useSeededServer();

const userId = async (email) => (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0].id;

// Runs `work` as ledgerproof_app inside one transaction, optionally acting for `actorId`, and always rolls back.
async function asApp(actorId, work) {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    if (actorId) await client.query("SELECT set_config('app.user_id', $1, true)", [actorId]);
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

test("RLS is enabled on every table in the public schema", async () => {
  const { rows } = await pool.query(
    "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity",
  );
  assert.deepEqual(rows, [], "tables without row-level security");
});

test("THREAT RLS: without a user set for the transaction, the app role cannot write a transaction", async () => {
  const alice = await userId("alice@ledgerline.com");
  await assert.rejects(
    asApp(null, (c) => c.query("INSERT INTO transactions (type, initiated_by) VALUES ('transfer', $1)", [alice])),
    /row-level security/,
  );
});

test("THREAT RLS: a user cannot start a transaction in someone else's name or debit someone else's account", async () => {
  const alice = await userId("alice@ledgerline.com");
  const bob = await userId("bob@ledgerline.com");
  await assert.rejects(
    asApp(alice, (c) => c.query("INSERT INTO transactions (type, initiated_by) VALUES ('transfer', $1)", [bob])),
    /row-level security/,
  );
  const bobAccount = (await accountOf("bob@ledgerline.com")).id;
  const aliceAccount = (await accountOf("alice@ledgerline.com")).id;
  await assert.rejects(
    asApp(alice, async (c) => {
      const tx = await c.query("INSERT INTO transactions (type, initiated_by) VALUES ('transfer', $1) RETURNING id", [alice]);
      await c.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_paise)
         VALUES ($1, $2, 'debit', 100), ($1, $3, 'credit', 100)`,
        [tx.rows[0].id, bobAccount, aliceAccount],
      );
    }),
    /row-level security/,
  );
});

test("THREAT RLS: only an admin may debit the vault", async () => {
  const alice = await userId("alice@ledgerline.com");
  const aliceAccount = (await accountOf("alice@ledgerline.com")).id;
  const vault = await vaultId();
  await assert.rejects(
    asApp(alice, async (c) => {
      const tx = await c.query("INSERT INTO transactions (type, initiated_by) VALUES ('deposit', $1) RETURNING id", [alice]);
      await c.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_paise)
         VALUES ($1, $2, 'debit', 100), ($1, $3, 'credit', 100)`,
        [tx.rows[0].id, vault, aliceAccount],
      );
    }),
    /row-level security/,
  );
});

test("THREAT RLS: a role with no policy, such as Supabase's anon, reads nothing even with a SELECT grant", async () => {
  await pool.query("DROP ROLE IF EXISTS rls_probe; CREATE ROLE rls_probe NOLOGIN; GRANT USAGE ON SCHEMA public TO rls_probe; GRANT SELECT ON ledger_entries, accounts TO rls_probe");
  const client = await pool.connect();
  try {
    await client.query("BEGIN; SET LOCAL ROLE rls_probe");
    const entries = await client.query("SELECT count(*)::int AS n FROM ledger_entries");
    const accounts = await client.query("SELECT count(*)::int AS n FROM accounts");
    assert.equal(entries.rows[0].n, 0);
    assert.equal(accounts.rows[0].n, 0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.query("REVOKE ALL ON ledger_entries, accounts FROM rls_probe; REVOKE USAGE ON SCHEMA public FROM rls_probe; DROP ROLE rls_probe");
  }
});

test("THREAT posted entries: a committed transaction cannot be changed, deleted or extended, even by the owner", async () => {
  const { rows } = await pool.query("SELECT e.id, e.transaction_id, e.account_id FROM ledger_entries e ORDER BY e.id LIMIT 1");
  assert.ok(rows[0], "the seed posts at least one transaction");
  const { id, transaction_id: txId } = rows[0];
  await assert.rejects(pool.query("UPDATE ledger_entries SET amount_paise = 1 WHERE id = $1", [id]), /append-only/);
  await assert.rejects(pool.query("DELETE FROM ledger_entries WHERE id = $1", [id]), /append-only/);
  await assert.rejects(pool.query("UPDATE transactions SET reference = 'edited' WHERE id = $1", [txId]), /append-only/);
  const alice = (await accountOf("alice@ledgerline.com")).id;
  const bob = (await accountOf("bob@ledgerline.com")).id;
  // A balanced pair would pass the double-entry check, so only the posted guard stops it.
  await assert.rejects(
    pool.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_paise)
       VALUES ($1, $2, 'debit', 1), ($1, $3, 'credit', 1)`,
      [txId, alice, bob],
    ),
    /already posted/,
  );
});

test("THREAT posted entries: money rows written inside a savepoint are refused, so the guard fails closed", async () => {
  const admin = await userId("admin@ledgerline.com");
  const alice = (await accountOf("alice@ledgerline.com")).id;
  const vault = await vaultId();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SAVEPOINT s");
    const tx = await client.query("INSERT INTO transactions (type, initiated_by) VALUES ('deposit', $1) RETURNING id", [admin]);
    await assert.rejects(
      client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_paise)
         VALUES ($1, $2, 'debit', 1), ($1, $3, 'credit', 1)`,
        [tx.rows[0].id, vault, alice],
      ),
      /already posted/,
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
