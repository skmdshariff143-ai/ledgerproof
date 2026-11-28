import { test } from "node:test";
import assert from "node:assert/strict";
import { accountOf, call, pool, tokenFor, useSeededServer } from "./helpers.js";

useSeededServer();

const transactionCount = async () => (await pool.query("SELECT count(*)::int AS n FROM transactions")).rows[0].n;
const pay = (token, body, key = "k-1") =>
  call("POST", "/api/transactions/transfer", { token, body, headers: { "Idempotency-Key": key } });

test("THREAT idempotency: the same key sent twice posts once and both answers name the same transaction", async () => {
  const token = await tokenFor("alice");
  const alice = await accountOf("alice@ledgerline.com");
  const bob = await accountOf("bob@ledgerline.com");
  const before = await transactionCount();
  const body = { fromAccountId: alice.id, toAccountId: bob.id, amountPaise: 2_500 };
  const first = await pay(token, body, "same-key");
  const second = await pay(token, body, "same-key");
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(second.body.transactionId, first.body.transactionId);
  assert.equal(second.headers.get("idempotent-replayed"), "true");
  assert.equal(await transactionCount(), before + 1);
  assert.equal((await accountOf("alice@ledgerline.com")).balance, alice.balance - 2_500);
});

test("THREAT invalid amounts: negative, zero, fractional, NaN, Infinity, overflow and string amounts get 400 and move nothing", async () => {
  const token = await tokenFor("alice");
  const alice = await accountOf("alice@ledgerline.com");
  const bob = await accountOf("bob@ledgerline.com");
  const before = await transactionCount();
  const rawBody = (amount) => `{"fromAccountId":"${alice.id}","toAccountId":"${bob.id}","amountPaise":${amount}}`;
  const bad = ["-100", "0", "10.5", '"NaN"', "NaN", "1e400", "9007199254740993", "99999999999999999999", '"100"', "null"];
  for (const [i, amount] of bad.entries()) {
    const res = await pay(token, rawBody(amount), `bad-${i}`);
    assert.equal(res.status, 400, `amountPaise ${amount} must be refused`);
    assert.equal(res.body.error.code, "INVALID_INPUT");
  }
  assert.equal(await transactionCount(), before);
  assert.equal((await accountOf("alice@ledgerline.com")).balance, alice.balance);
});

test("THREAT unknown fields: every write route refuses fields it does not define", async () => {
  const alice = await tokenFor("alice");
  const admin = await tokenFor("admin");
  const aliceAccount = await accountOf("alice@ledgerline.com");
  const bobAccount = await accountOf("bob@ledgerline.com");
  const key = { "Idempotency-Key": "extra-1" };
  const cases = [
    ["/api/auth/login", undefined, { email: "alice@ledgerline.com", password: "Alice@123", role: "admin" }],
    ["/api/auth/register", undefined, { email: "new@example.com", password: "long-enough-1", role: "admin" }],
    ["/api/transactions/transfer", alice, { fromAccountId: aliceAccount.id, toAccountId: bobAccount.id, amountPaise: 100, fee: -50 }],
    ["/api/transactions/withdraw", alice, { fromAccountId: aliceAccount.id, amountPaise: 100, toAccountId: bobAccount.id }],
    ["/api/transactions/deposit", admin, { toAccountId: aliceAccount.id, amountPaise: 100, fromAccountId: bobAccount.id }],
  ];
  const before = await transactionCount();
  for (const [path, token, body] of cases) {
    const res = await call("POST", path, { token, body, headers: key });
    assert.equal(res.status, 400, `${path} must refuse an unknown field`);
    assert.equal(res.body.error.code, "INVALID_INPUT");
  }
  assert.equal(await transactionCount(), before);
  const registered = await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'new@example.com'");
  assert.equal(registered.rows[0].n, 0);
});

test("THREAT unauthorized access: no token, a garbage token and the wrong role are refused on money routes", async () => {
  const alice = await accountOf("alice@ledgerline.com");
  const bob = await accountOf("bob@ledgerline.com");
  const body = { fromAccountId: alice.id, toAccountId: bob.id, amountPaise: 100 };
  const before = await transactionCount();
  assert.equal((await pay(undefined, body, "u-1")).status, 401);
  assert.equal((await pay("not.a.token", body, "u-2")).status, 401);
  const auditor = await tokenFor("auditor");
  assert.equal((await pay(auditor, body, "u-3")).status, 403);
  const bobToken = await tokenFor("bob");
  assert.equal((await pay(bobToken, body, "u-4")).status, 403, "Bob cannot spend from Alice's account");
  assert.equal(await transactionCount(), before);
});

test("THREAT path encoding: encoded routes never reach a handler without its auth check, and bad encodings get 400", async () => {
  for (const path of ["/api/%61ccounts", "/api/accounts%2F", "/%61pi/accounts", "/api/ledger/%72econcile"]) {
    const res = await call("GET", path);
    assert.ok([401, 404].includes(res.status), `${path} answered ${res.status}`);
    assert.ok(!("accounts" in (res.body ?? {})) && !("balanced" in (res.body ?? {})), `${path} must not return data`);
  }
  const malformed = await call("GET", "/api/%E0%A4%A");
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, "INVALID_INPUT");
});

test("security headers are on every API response, errors included", async () => {
  for (const res of [await call("GET", "/health"), await call("GET", "/api/accounts"), await call("GET", "/nope")]) {
    assert.match(res.headers.get("strict-transport-security"), /max-age=\d+/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  }
});

test("THREAT error leaks: database and validation errors return no SQL, stack or driver detail", async () => {
  const token = await tokenFor("alice");
  const alice = await accountOf("alice@ledgerline.com");
  const res = await pay(token, { fromAccountId: alice.id, toAccountId: "00000000-0000-0000-0000-000000000000", amountPaise: 100 }, "leak-1");
  const text = JSON.stringify(res.body);
  assert.ok(res.status >= 400 && res.status < 500, `got ${res.status}`);
  assert.doesNotMatch(text, /select|insert|relation|violat|stack|at \w+ \(|pg_|postgres/i);
});

test("THREAT bootstrap probing: without the secret, even a malformed body gets 403 and a denied audit row", async () => {
  process.env.BOOTSTRAP_SECRET = "test-bootstrap-secret-2026";
  try {
    const res = await call("POST", "/api/system/bootstrap", { body: { bootstrapSecret: "wrong", extra: "x".repeat(300) } });
    assert.equal(res.status, 403);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'ADMIN_BOOTSTRAP' AND outcome = 'denied'");
    assert.equal(rows[0].n, 1);
  } finally {
    delete process.env.BOOTSTRAP_SECRET;
  }
});

test("THREAT KYC bypass through account creation: an admin cannot open an active account for a pending user", async () => {
  const reg = await call("POST", "/api/auth/register", { body: { email: "pending.person@example.com", password: "Pending@123" } });
  assert.equal(reg.status, 201);
  const admin = await tokenFor("admin");
  const res = await call("POST", "/api/accounts", { token: admin, body: { ownerId: reg.body.user.id } });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "KYC_PENDING");
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM accounts WHERE owner_id = $1 AND lower(status) = 'active'", [reg.body.user.id]);
  assert.equal(rows[0].n, 0);
});
