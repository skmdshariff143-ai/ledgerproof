import { createHash, timingSafeEqual } from "node:crypto";
import cors from "cors";
import express from "express";
import { audit, verifyAuditChain } from "./audit.js";
import { allowRoles, authenticate, deny, login, registerUser, revokeToken } from "./auth.js";
import { inTransaction } from "./db.js";
import { fail, HTTP_STATUS, isUuid } from "./errors.js";
import { hashPassword } from "./password.js";
import { checkRateLimiterHealth, rateLimitMiddleware } from "./rate-limit.js";
import { parseBody, schemas } from "./schemas.js";
import { transfer, validateAmountAndKey } from "./transfer.js";

const ALL_ROLES = ["admin", "account_holder", "auditor"];
const ACCOUNT_COLUMNS = "id, account_number, account_type, owner_id, owner_id AS user_id, 'INR' AS currency, status, balance_paise::text AS balance_paise, balance_paise::text AS balance, 1 AS version, created_at";

function requireUuid(value, name) {
  if (!isUuid(value)) throw fail("INVALID_INPUT", `${name} must be a lowercase UUID`);
}

// Account numbers are meant to be shared with whoever pays you, so an unknown one is a plain 404.
async function accountIdByNumber(pool, number) {
  if (typeof number !== "string" || !/^[A-Z0-9-]{1,32}$/.test(number)) {
    throw fail("INVALID_INPUT", "toAccountNumber is not a valid account number");
  }
  const { rows } = await pool.query("SELECT id FROM accounts WHERE account_number = $1", [number]);
  if (rows.length === 0) throw fail("ACCOUNT_NOT_FOUND", "account not found");
  return rows[0].id;
}

// Compares two secrets in constant time. Hashing first gives both sides the same length.
function sameSecret(provided, expected) {
  const digest = (value) => createHash("sha256").update(String(value)).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

// Sent on every response. The API only returns JSON, so its CSP allows nothing to load or frame it.
const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

async function findAccount(db, id) {
  const { rows } = await db.query(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

// `allowedOrigins` are the browser origins that may read responses (CORS). Empty means none.
// Requests carry a bearer token, not cookies, so CORS is not what protects the data: the
// token is. CORS only decides which web pages may read the answers.
export function createApp(pool, { jwtSecret, allowedOrigins = [], trustProxy = false, ready = Promise.resolve() }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);
  app.use((req, res, next) => {
    res.set(SECURITY_HEADERS);
    next();
  });
  // Routes are matched on the raw path, and each protected route carries its own auth check, so an
  // encoded path such as /api/%61ccounts matches no route and gets a 404, never an unchecked handler.
  // Any path-based check here compares the decoded path, and a malformed encoding is refused outright.
  app.use((req, res, next) => {
    try {
      req.decodedPath = decodeURIComponent(req.path);
    } catch {
      return res.status(400).json({ error: { code: "INVALID_INPUT", message: "malformed percent-encoding in the path" } });
    }
    next();
  });
  app.use(cors({ origin: allowedOrigins, exposedHeaders: ["Idempotent-Replayed"] }));
  // `ready` rejects when startup checks fail (see role-check.js); every request then fails closed with a 500.
  // /ready answers for itself, so a failed startup check still gets its stable 503 shape.
  app.use(async (req, res, next) => {
    if (req.decodedPath.toLowerCase() !== "/ready") await ready;
    next();
  });
  app.use(express.json({ limit: "10kb" }));

  // Deny by default: every route except login must name the roles allowed to call it.
  const route = (method, path, roles, handler) =>
    app[method](path, authenticate(pool, jwtSecret), allowRoles(pool, roles), handler);

  // Runs a state-changing handler and records any failure other than an already-audited denial.
  async function audited(req, action, target, work) {
    try {
      return await work();
    } catch (err) {
      if (err.code !== "FORBIDDEN") {
        // If the audit write itself fails, log that, but still report the original error.
        await audit(pool, { actor: req.user, action, target, ip: req.ip, details: { code: err.code ?? "INTERNAL" }, outcome: "error" })
          .catch((auditErr) => console.error("audit write failed", auditErr));
      }
      throw err;
    }
  }

  app.get("/health", (req, res) => {
    res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/ready", async (req, res) => {
    let database = "startup_check_failed";
    try {
      await ready;
      database = "unreachable";
      await pool.query("SELECT 1");
      database = "connected";
      const rl = await checkRateLimiterHealth(pool);
      const healthy = rl.status === "ready";
      res.status(healthy ? 200 : 503).json({ status: healthy ? "healthy" : "degraded", database, rateLimiter: rl.status, rateLimiterBackend: rl.backend });
    } catch (err) {
      // Driver messages can name the host, port and role, so only the error code is logged and nothing is returned.
      console.error("readiness check failed", { database, code: err.code ?? "UNKNOWN" });
      res.status(503).json({ status: "degraded", database, rateLimiter: "unknown", rateLimiterBackend: "unknown" });
    }
  });

  const authRateLimit = rateLimitMiddleware(pool, { prefix: "auth", maxPoints: 120, windowSeconds: 60 });

  app.post("/api/auth/login", authRateLimit, async (req, res) => {
    res.json({ token: await login(pool, jwtSecret, parseBody(schemas.login, req.body), req.ip) });
  });

  app.post("/api/auth/register", authRateLimit, async (req, res) => {
    const result = await registerUser(pool, jwtSecret, parseBody(schemas.register, req.body), req.ip);
    res.status(201).json(result);
  });

  route("post", "/api/auth/logout", ALL_ROLES, async (req, res) => {
    await revokeToken(pool, req.tokenPayload);
    await audit(pool, { actor: req.user, action: "logout", ip: req.ip, outcome: "success" });
    res.json({ status: "logged_out" });
  });

  app.get("/api/system/status", async (req, res) => {
    const { rows } = await pool.query("SELECT count(*)::int AS admins FROM users WHERE lower(role) = 'admin'");
    res.json({ initialized: rows[0].admins > 0, adminCount: rows[0].admins });
  });

  const bootstrapRateLimit = rateLimitMiddleware(pool, { prefix: "bootstrap", maxPoints: 5, windowSeconds: 60 });

  app.post("/api/system/bootstrap", bootstrapRateLimit, async (req, res) => {
    // The secret is checked before the body, so a caller without it always gets 403 and a denied audit row.
    const raw = req.body ?? {};
    const expectedSecret = process.env.BOOTSTRAP_SECRET;
    const providedSecret = req.get("X-Bootstrap-Secret") ?? raw.bootstrapSecret ?? raw.secret;
    if (!expectedSecret || typeof providedSecret !== "string" || !sameSecret(providedSecret, expectedSecret)) {
      await audit(pool, { actor: null, action: "ADMIN_BOOTSTRAP", ip: req.ip, details: { reason: "invalid_secret" }, outcome: "denied" })
        .catch(() => {});
      throw fail("FORBIDDEN", "valid bootstrap secret is required");
    }
    const body = parseBody(schemas.bootstrap, raw);
    const email = (body.email ?? "admin@ledgerline.com").trim().toLowerCase();
    const password = body.password ?? "Admin@123";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== "string" || password.length < 8) {
      throw fail("INVALID_INPUT", "valid email and password (min 8 chars) required");
    }
    const passwordHash = await hashPassword(password);
    const result = await inTransaction(pool, async (client) => {
      const existingAdmins = await client.query("SELECT count(*)::int AS count FROM users WHERE lower(role) = 'admin'");
      if (existingAdmins.rows[0].count > 0) {
        throw fail("ALREADY_BOOTSTRAPPED", "first admin already exists");
      }
      const userRes = await client.query(
        "INSERT INTO users (email, password_hash, role, status) VALUES ($1, $2, 'admin', 'ACTIVE') RETURNING id, email, role, status, created_at",
        [email, passwordHash],
      );
      const adminUser = userRes.rows[0];
      const vaultRes = await client.query("SELECT id, account_number FROM accounts WHERE account_type = 'system_vault' LIMIT 1");
      await audit(client, {
        actor: adminUser,
        action: "ADMIN_BOOTSTRAP",
        targetType: "user",
        target: `user:${adminUser.id}`,
        ip: req.ip,
        details: { email: adminUser.email, vaultId: vaultRes.rows[0]?.id },
        outcome: "success",
      });
      return { admin: adminUser, vault: vaultRes.rows[0] };
    });
    res.status(201).json(result);
  });

  route("get", "/api/me", ALL_ROLES, (req, res) => {
    res.json({ user: req.user });
  });

  route("get", "/api/accounts", ALL_ROLES, async (req, res) => {
    const { rows } = req.user.role === "account_holder"
      ? await pool.query(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE owner_id = $1 ORDER BY created_at`, [req.user.id])
      : await pool.query(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY created_at`);
    res.json({ accounts: rows });
  });

  route("get", "/api/accounts/:id/statement", ALL_ROLES, async (req, res) => {
    const target = `account:${req.params.id}`;
    requireUuid(req.params.id, "account id");
    const account = await findAccount(pool, req.params.id);
    // A missing account and someone else's account look the same, so ids cannot be probed.
    if (req.user.role === "account_holder" && account?.owner_id !== req.user.id) {
      await deny(pool, req, "read_statement", target);
    }
    if (!account) throw fail("ACCOUNT_NOT_FOUND", "account not found");
    const { rows } = await pool.query(
      `SELECT e.id, e.transaction_id, t.type, e.direction, e.amount_paise::text AS amount_paise,
              e.running_balance_paise::text AS running_balance_paise, e.created_at
         FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1 ORDER BY e.id`,
      [account.id],
    );
    await audit(pool, { actor: req.user, action: "read_statement", target, ip: req.ip, outcome: "success" });
    res.json({ account, entries: rows });
  });

  // owner_id can never change (accounts_guard), so checking it before the money moves is safe.
  // A missing account gets the same 403 as someone else's.
  async function requireOwnAccount(req, accountId, action) {
    requireUuid(accountId, "account id");
    const account = await findAccount(pool, accountId);
    if (account?.owner_id !== req.user.id) await deny(pool, req, action, `account:${accountId}`);
  }

  async function vaultId() {
    const { rows } = await pool.query("SELECT id FROM accounts WHERE account_type = 'system_vault'");
    return rows[0].id;
  }

  const moveMoney = (req, from, to, amountPaise) =>
    transfer(pool, { actor: req.user, ip: req.ip, from, to, amountPaise, idempotencyKey: req.get("Idempotency-Key") });

  // Every money route is audited and idempotent. A replay answers exactly like the first
  // call (201, same body); only the Idempotent-Replayed header and its own audit row differ.
  // The body is checked against `schema` inside audited(), so a malformed request is audited as a failure.
  function moneyRoute(path, roles, action, schema, targetAccountOf, work) {
    route("post", path, roles, async (req, res) => {
      const body = req.body ?? {};
      // Only a well-formed id goes into the audit row, so a caller cannot write arbitrary text there.
      const accountId = targetAccountOf(body);
      const target = `account:${isUuid(accountId) ? accountId : "invalid"}`;
      const result = await audited(req, action, target, () => work(req, parseBody(schema, body)));
      if (result.replayed) {
        // The payment already committed; a failing audit write must not turn that into a 500.
        await audit(pool, { actor: req.user, action, target, ip: req.ip, details: { transactionId: result.transactionId, replayed: true }, outcome: "success" })
          .catch((auditErr) => console.error("audit write failed", auditErr));
        res.set("Idempotent-Replayed", "true");
      }
      res.status(201).json({ transactionId: result.transactionId });
    });
  }

  moneyRoute("/api/transactions/transfer", ["account_holder"], "transfer", schemas.transfer, (b) => b.fromAccountId, async (req, b) => {
    await requireOwnAccount(req, b.fromAccountId, "transfer");
    if (b.toAccountNumber !== undefined && b.toAccountId !== undefined) {
      throw fail("INVALID_INPUT", "send toAccountId or toAccountNumber, not both");
    }
    let toAccountId = b.toAccountId;
    if (b.toAccountNumber !== undefined) {
      validateAmountAndKey({ amountPaise: b.amountPaise, idempotencyKey: req.get("Idempotency-Key") });
      toAccountId = await accountIdByNumber(pool, b.toAccountNumber);
    }
    // Paying the vault is a withdrawal; it must go through the withdrawal route, not this one.
    if (isUuid(toAccountId) && (await findAccount(pool, toAccountId))?.account_type === "system_vault") {
      throw fail("INVALID_INPUT", "transfers must go to a user account");
    }
    return moveMoney(req, b.fromAccountId, toAccountId, b.amountPaise);
  });

  // Deposits are money entering the system, so only an admin can create them; the vault pays.
  moneyRoute("/api/transactions/deposit", ["admin"], "deposit", schemas.deposit, (b) => b.toAccountId, async (req, b) => {
    requireUuid(b.toAccountId, "toAccountId");
    return moveMoney(req, await vaultId(), b.toAccountId, b.amountPaise);
  });

  moneyRoute("/api/transactions/withdraw", ["account_holder"], "withdraw", schemas.withdraw, (b) => b.fromAccountId, async (req, b) => {
    await requireOwnAccount(req, b.fromAccountId, "withdraw");
    return moveMoney(req, b.fromAccountId, await vaultId(), b.amountPaise);
  });

  route("get", "/api/ledger/reconcile", ["admin", "auditor"], async (req, res) => {
    const report = await inTransaction(pool, async (client) => {
      // One snapshot for every check, so transfers committing meanwhile cannot cause false alarms.
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const totals = (await client.query(
        `SELECT COALESCE(SUM(amount_paise) FILTER (WHERE direction = 'debit'), 0)::text AS debits_paise,
                COALESCE(SUM(amount_paise) FILTER (WHERE direction = 'credit'), 0)::text AS credits_paise,
                count(*)::int AS entries
           FROM ledger_entries`,
      )).rows[0];
      // Starts from transactions, so one with no ledger rows at all is reported too.
      const unbalanced = await client.query(
        `SELECT t.id AS transaction_id FROM transactions t LEFT JOIN ledger_entries e ON e.transaction_id = t.id
          GROUP BY t.id
         HAVING count(e.id) = 0
             OR SUM(CASE e.direction WHEN 'debit' THEN e.amount_paise ELSE -e.amount_paise END) <> 0`,
      );
      const accounts = await client.query(
        `SELECT a.id, a.account_number, a.account_type, a.balance_paise::text AS stored_paise,
                COALESCE(SUM(CASE e.direction WHEN 'credit' THEN e.amount_paise ELSE -e.amount_paise END), 0)::text AS ledger_paise,
                (SELECT running_balance_paise FROM ledger_entries WHERE account_id = a.id ORDER BY id DESC LIMIT 1)::text AS last_running_paise
           FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
          GROUP BY a.id ORDER BY a.account_number`,
      );
      return { totals, unbalanced: unbalanced.rows, accounts: accounts.rows };
    });
    const problems = [
      ...report.unbalanced.map((r) => ({ type: "unbalanced_transaction", transactionId: r.transaction_id })),
      ...report.accounts.flatMap((a) => [
        a.stored_paise !== a.ledger_paise && { type: "balance_mismatch", accountId: a.id, storedPaise: a.stored_paise, ledgerPaise: a.ledger_paise },
        a.last_running_paise !== null && a.last_running_paise !== a.stored_paise &&
          { type: "running_balance_mismatch", accountId: a.id, storedPaise: a.stored_paise, lastRunningPaise: a.last_running_paise },
        a.account_type === "user_checking" && BigInt(a.stored_paise) < 0n &&
          { type: "negative_user_balance", accountId: a.id, storedPaise: a.stored_paise },
      ].filter(Boolean)),
    ];
    const balanced = report.totals.debits_paise === report.totals.credits_paise && problems.length === 0;
    await audit(pool, { actor: req.user, action: "reconcile", ip: req.ip, details: { balanced, problems: problems.length }, outcome: "success" });
    res.json({ balanced, totals: report.totals, accountsChecked: report.accounts.length, problems });
  });

  route("post", "/api/accounts", ["admin"], async (req, res) => {
    const ownerId = req.body?.ownerId;
    const account = await audited(req, "create_account", `user:${isUuid(ownerId) ? ownerId : "invalid"}`, () => {
      parseBody(schemas.createAccount, req.body);
      return inTransaction(pool, async (client) => {
        // An account opens active, so only an active holder may get one; otherwise this would skip KYC approval.
        const owner = await client.query("SELECT role, lower(status) AS status FROM users WHERE id = $1", [ownerId]);
        if (owner.rows[0]?.role !== "account_holder") throw fail("INVALID_INPUT", "owner must be an account holder");
        if (owner.rows[0].status !== "active") throw fail("KYC_PENDING", "owner is not active: approve the user instead");
        const { rows } = await client.query(
          `INSERT INTO accounts (account_type, owner_id) VALUES ('user_checking', $1) RETURNING ${ACCOUNT_COLUMNS}`,
          [ownerId],
        );
        await audit(client, { actor: req.user, action: "create_account", target: `account:${rows[0].id}`, ip: req.ip, details: { ownerId }, outcome: "success" });
        return rows[0];
      });
    });
    res.status(201).json({ account });
  });

  for (const [action, status] of [["freeze", "frozen"], ["unfreeze", "active"]]) {
    route("post", `/api/accounts/:id/${action}`, ["admin"], async (req, res) => {
      const target = `account:${req.params.id}`;
      const account = await audited(req, action, target, () => {
        requireUuid(req.params.id, "account id");
        return inTransaction(pool, async (client) => {
          // Only user accounts: freezing the vault would stop every deposit. A pending-KYC account changes only
          // through approve or reject, and an account is made active again only while its owner is active, so
          // freeze and unfreeze cannot be used to get round onboarding.
          const { rows } = await client.query(
            `UPDATE accounts SET status = $2
              WHERE id = $1 AND account_type = 'user_checking' AND lower(status) <> 'pending_kyc'
                AND ($2 <> 'active' OR owner_id IN (SELECT id FROM users WHERE lower(status) = 'active'))
              RETURNING ${ACCOUNT_COLUMNS}`,
            [req.params.id, status],
          );
          if (rows.length === 0) {
            const current = await client.query("SELECT status FROM accounts WHERE id = $1 AND account_type = 'user_checking'", [req.params.id]);
            if (!current.rows[0]) throw fail("ACCOUNT_NOT_FOUND", "user account not found");
            if (current.rows[0].status.toLowerCase() === "pending_kyc") throw fail("KYC_PENDING", "account is waiting for KYC approval: approve or reject the user instead");
            throw fail("ACCOUNT_FROZEN", "the account's owner is not active: use the user's onboarding actions instead");
          }
          await audit(client, { actor: req.user, action, target, ip: req.ip, outcome: "success" });
          return rows[0];
        });
      });
      res.json({ account });
    });
  }

  // Password hashes are never selected.
  route("get", "/api/users", ["admin"], async (req, res) => {
    const { rows } = await pool.query("SELECT id, email, role, created_at FROM users ORDER BY created_at, email");
    await audit(pool, { actor: req.user, action: "read_users", ip: req.ip, outcome: "success" });
    res.json({ users: rows });
  });

  route("get", "/api/admin/users", ["admin"], async (req, res) => {
    let rows;
    try {
      ({ rows } = await pool.query("SELECT id, email, role, status, created_at FROM users ORDER BY created_at, email"));
    } catch (err) {
      if (err.code !== "42703") throw err;
      ({ rows } = await pool.query(
        "SELECT u.id, u.email, u.role, COALESCE((SELECT a.status FROM accounts a WHERE a.owner_id = u.id ORDER BY a.created_at LIMIT 1), 'active') AS status, u.created_at FROM users u ORDER BY u.created_at, u.email",
      ));
    }
    await audit(pool, { actor: req.user, action: "read_users", ip: req.ip, outcome: "success" });
    res.json({ users: rows });
  });

  for (const [subpath, userStatus, accountStatus, auditAction] of [
    ["approve", "active", "active", "USER_ONBOARD_APPROVED"],
    ["reject", "rejected", "frozen", "USER_ONBOARD_REJECTED"],
    ["freeze", "frozen", "frozen", "ACCOUNT_FROZEN"],
  ]) {
    route("post", `/api/admin/users/:id/${subpath}`, ["admin"], async (req, res) => {
      const userId = req.params.id;
      const target = `user:${userId}`;
      const result = await audited(req, auditAction, target, () => {
        requireUuid(userId, "user id");
        return inTransaction(pool, async (client) => {
          const userRes = await client.query(
            "UPDATE users SET status = $2 WHERE id = $1 AND lower(role) = 'account_holder' RETURNING id, email, role, status, created_at",
            [userId, userStatus],
          );
          if (userRes.rows.length === 0) throw fail("USER_NOT_FOUND", "account holder not found");
          const updatedUser = userRes.rows[0];
          const existingAcc = await client.query(
            `UPDATE accounts SET status = $2 WHERE owner_id = $1 AND account_type = 'user_checking' RETURNING ${ACCOUNT_COLUMNS}`,
            [userId, accountStatus],
          );
          let account = existingAcc.rows[0] ?? null;
          if (!account && subpath === "approve") {
            const created = await client.query(
              `INSERT INTO accounts (account_type, owner_id, status, currency) VALUES ('user_checking', $1, 'active', 'INR') RETURNING ${ACCOUNT_COLUMNS}`,
              [userId],
            );
            account = created.rows[0];
          }
          await audit(client, {
            actor: req.user,
            action: auditAction,
            targetType: "user",
            target,
            ip: req.ip,
            details: { userId, status: userStatus, accountId: account?.id ?? null },
            outcome: "success",
          });
          return { user: updatedUser, account };
        });
      });
      res.json(result);
    });
  }

  // The double-entry ledger itself: every row is one side of a transaction.
  route("get", "/api/ledger/entries", ["admin", "auditor"], async (req, res) => {
    const { rows } = await pool.query(
      `SELECT e.id, e.transaction_id, t.type, a.account_number, e.direction,
              e.amount_paise::text AS amount_paise, e.running_balance_paise::text AS running_balance_paise,
              u.email AS initiated_by, e.created_at
         FROM ledger_entries e
         JOIN transactions t ON t.id = e.transaction_id
         JOIN accounts a ON a.id = e.account_id
         JOIN users u ON u.id = t.initiated_by
        ORDER BY e.id DESC LIMIT 200`,
    );
    await audit(pool, { actor: req.user, action: "read_ledger", ip: req.ip, outcome: "success" });
    res.json({ entries: rows });
  });

  async function listAuditLogs(req, res) {
    const { action, outcome, actorRole, limit = "200", offset = "0" } = req.query ?? {};
    const parsedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 500);
    const parsedOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const conditions = [];
    const params = [];
    if (typeof action === "string" && action.trim()) {
      params.push(action.trim());
      conditions.push(`action = $${params.length}`);
    }
    if (typeof outcome === "string" && outcome.trim()) {
      params.push(outcome.trim());
      conditions.push(`outcome = $${params.length}`);
    }
    if (typeof actorRole === "string" && actorRole.trim()) {
      params.push(actorRole.trim());
      conditions.push(`lower(actor_role) = lower($${params.length})`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(parsedLimit, parsedOffset);
    let rows;
    try {
      ({ rows } = await pool.query(
        `SELECT id, seq, actor_user_id, actor_id, actor_role, action, target_type, target, target_id,
                ip, ip_address, details, metadata, outcome, previous_hash, entry_hash, created_at
           FROM audit_log
           ${whereClause}
          ORDER BY id DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      ));
    } catch (err) {
      if (err.code !== "42703") throw err;
      ({ rows } = await pool.query(
        `SELECT id, id AS seq, actor_user_id, actor_user_id AS actor_id, actor_role, action, target, target AS target_id,
                ip, ip AS ip_address, details, details AS metadata, outcome, created_at
           FROM audit_log
           ${whereClause}
          ORDER BY id DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      ));
    }
    await audit(pool, { actor: req.user, action: "read_audit_log", ip: req.ip, outcome: "success" });
    res.json({ entries: rows });
  }

  route("get", "/api/audit-logs", ["admin", "auditor"], listAuditLogs);
  route("get", "/api/admin/audit-logs", ["admin", "auditor"], listAuditLogs);

  route("get", "/api/admin/audit-logs/verify", ["admin", "auditor"], async (req, res) => {
    const report = await verifyAuditChain(pool);
    res.json(report);
  });

  app.use((req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "no such route" } });
  });

  app.use((err, req, res, next) => {
    // Malformed or oversized JSON bodies, reported by express.json().
    if (err.type && err.status >= 400 && err.status < 500) {
      return res.status(400).json({ error: { code: "INVALID_INPUT", message: "request body must be valid JSON under 10kb" } });
    }
    const status = HTTP_STATUS[err.code];
    if (status) return res.status(status).json({ error: { code: err.code, message: err.message } });
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "internal error" } });
  });

  return app;
}
