/**
 * database.js — SQLite persistence layer for SimpleRecover
 *
 * Uses better-sqlite3 for synchronous, high-performance queries.
 * All tables include created_at timestamps for temporal analysis.
 */

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'simple-recover.db');
const db = new Database(DB_PATH);

// Enable WAL mode for better concurrency between webhook writer and API reader
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Initialize all tables if they don't exist.
 */
function initSchema() {
  // Raw Stripe events — immutable log
  db.exec(`
    CREATE TABLE IF NOT EXISTS stripe_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      stripe_id   TEXT NOT NULL UNIQUE,
      type        TEXT NOT NULL,
      account     TEXT,
      payload     TEXT NOT NULL,          -- JSON string of the full event
      created_at  INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_events_type     ON stripe_events(type);
    CREATE INDEX IF NOT EXISTS idx_events_account  ON stripe_events(account);
    CREATE INDEX IF NOT EXISTS idx_events_created  ON stripe_events(created_at);
  `);

  // Failed payments — extracted from invoice.payment_failed & payment_intent.payment_failed
  db.exec(`
    CREATE TABLE IF NOT EXISTS failed_payments (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      stripe_invoice_id    TEXT,
      stripe_payment_intent_id TEXT,
      stripe_subscription_id   TEXT,
      stripe_customer_id   TEXT,
      amount_due           INTEGER,        -- in cents
      currency             TEXT,
      failure_code         TEXT,
      failure_message      TEXT,
      status               TEXT DEFAULT 'failed',
      recovered_at         INTEGER,        -- unixepoch when recovered
      recovery_attempts    INTEGER DEFAULT 0,
      created_at           INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_fp_customer       ON failed_payments(stripe_customer_id);
    CREATE INDEX IF NOT EXISTS idx_fp_subscription   ON failed_payments(stripe_subscription_id);
    CREATE INDEX IF NOT EXISTS idx_fp_status         ON failed_payments(status);
    CREATE INDEX IF NOT EXISTS idx_fp_created        ON failed_payments(created_at);
  `);

  // Subscriptions — mirrored from customer.subscription.updated events
  db.exec(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      stripe_subscription_id TEXT NOT NULL UNIQUE,
      stripe_customer_id   TEXT,
      status               TEXT NOT NULL,   -- active, past_due, canceled, etc.
      current_period_end   INTEGER,
      cancel_at_period_end INTEGER DEFAULT 0,
      plan_id              TEXT,
      plan_nickname        TEXT,
      amount               INTEGER,        -- in cents
      currency             TEXT,
      mrr                  INTEGER,        -- normalized monthly revenue in cents
      past_due_since       INTEGER,        -- unixepoch when first entered past_due
      created_at           INTEGER DEFAULT (unixepoch()),
      updated_at           INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_sub_customer      ON subscriptions(stripe_customer_id);
    CREATE INDEX IF NOT EXISTS idx_sub_status         ON subscriptions(status);
    CREATE INDEX IF NOT EXISTS idx_sub_plan           ON subscriptions(plan_id);
  `);

  // Recovery attempts — log every dunning/retry action we initiate
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_attempts (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      failed_payment_id    INTEGER NOT NULL,
      method               TEXT NOT NULL,   -- 'retry', 'email', 'manual'
      status               TEXT NOT NULL,   -- 'pending', 'success', 'failed'
      stripe_invoice_id    TEXT,
      response             TEXT,             -- JSON result from Stripe if any
      created_at           INTEGER DEFAULT (unixepoch()),
      FOREIGN KEY (failed_payment_id) REFERENCES failed_payments(id)
    );
    CREATE INDEX IF NOT EXISTS idx_ra_failed_payment ON recovery_attempts(failed_payment_id);
  `);

  console.log('[DB] Schema initialized at', DB_PATH);
}

/* ───────────────────── Prepared Statements ───────────────────── */

const stmts = {
  insertEvent: db.prepare(`
    INSERT INTO stripe_events (stripe_id, type, account, payload)
    VALUES (@stripe_id, @type, @account, @payload)
    ON CONFLICT(stripe_id) DO NOTHING
  `),

  insertFailedPayment: db.prepare(`
    INSERT INTO failed_payments (
      stripe_invoice_id, stripe_payment_intent_id, stripe_subscription_id,
      stripe_customer_id, amount_due, currency,
      failure_code, failure_message
    ) VALUES (
      @stripe_invoice_id, @stripe_payment_intent_id, @stripe_subscription_id,
      @stripe_customer_id, @amount_due, @currency,
      @failure_code, @failure_message
    )
    ON CONFLICT DO NOTHING
  `),

  markRecovered: db.prepare(`
    UPDATE failed_payments
    SET status = 'recovered', recovered_at = unixepoch(), recovery_attempts = recovery_attempts + 1
    WHERE stripe_invoice_id = @stripe_invoice_id
  `),

  upsertSubscription: db.prepare(`
    INSERT INTO subscriptions (
      stripe_subscription_id, stripe_customer_id, status,
      current_period_end, cancel_at_period_end,
      plan_id, plan_nickname, amount, currency, mrr, past_due_since
    ) VALUES (
      @stripe_subscription_id, @stripe_customer_id, @status,
      @current_period_end, @cancel_at_period_end,
      @plan_id, @plan_nickname, @amount, @currency, @mrr, @past_due_since
    )
    ON CONFLICT(stripe_subscription_id) DO UPDATE SET
      status = excluded.status,
      current_period_end = excluded.current_period_end,
      cancel_at_period_end = excluded.cancel_at_period_end,
      plan_id = excluded.plan_id,
      plan_nickname = excluded.plan_nickname,
      amount = excluded.amount,
      currency = excluded.currency,
      mrr = excluded.mrr,
      past_due_since = COALESCE(excluded.past_due_since, past_due_since),
      updated_at = unixepoch()
  `),

  insertRecoveryAttempt: db.prepare(`
    INSERT INTO recovery_attempts
      (failed_payment_id, method, status, stripe_invoice_id, response)
    VALUES (@failed_payment_id, @method, @status, @stripe_invoice_id, @response)
  `),

  // Analytics queries
  getFailedPayments: db.prepare(`
    SELECT * FROM failed_payments
    WHERE created_at >= @since
    ORDER BY created_at DESC
    LIMIT @limit OFFSET @offset
  `),

  getFailedPaymentsCount: db.prepare(`
    SELECT COUNT(*) as total FROM failed_payments WHERE created_at >= @since
  `),

  getMrrAtRisk: db.prepare(`
    SELECT COALESCE(SUM(mrr), 0) as mrr_at_risk, COUNT(*) as count
    FROM subscriptions
    WHERE status IN ('past_due', 'unpaid')
  `),

  getTotalMrr: db.prepare(`
    SELECT COALESCE(SUM(mrr), 0) as total_mrr
    FROM subscriptions
    WHERE status = 'active'
  `),

  getRecoveryStats: db.prepare(`
    SELECT
      COUNT(*) as total_failed,
      SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END) as recovered,
      AVG(recovery_attempts) as avg_attempts
    FROM failed_payments
    WHERE created_at >= @since
  `),

  getEvents: db.prepare(`
    SELECT * FROM stripe_events
    WHERE created_at >= @since
    ORDER BY created_at DESC
    LIMIT @limit OFFSET @offset
  `),

  getEventsCount: db.prepare(`
    SELECT COUNT(*) as total FROM stripe_events WHERE created_at >= @since
  `),

  getSubscriptionByStripeId: db.prepare(`
    SELECT * FROM subscriptions WHERE stripe_subscription_id = @id
  `),

  getFailedPaymentByInvoice: db.prepare(`
    SELECT * FROM failed_payments WHERE stripe_invoice_id = @stripe_invoice_id
  `),
};

/* ───────────────────── Helper Functions ───────────────────── */

/**
 * Store a raw Stripe webhook event.
 */
function storeEvent({ stripe_id, type, account, payload }) {
  return stmts.insertEvent.run({ stripe_id, type, account, payload: JSON.stringify(payload) });
}

/**
 * Extract and store a failed payment from an invoice.payment_failed event.
 */
function storeFailedPaymentFromInvoice(event) {
  const invoice = event.data?.object || {};
  const pi = invoice.payment_intent ? { id: invoice.payment_intent } : {};
  const charge = invoice.charge ? { failure_code: null, failure_message: null } : {};

  return stmts.insertFailedPayment.run({
    stripe_invoice_id: invoice.id,
    stripe_payment_intent_id: pi.id || null,
    stripe_subscription_id: invoice.subscription || null,
    stripe_customer_id: invoice.customer || null,
    amount_due: invoice.amount_due || 0,
    currency: invoice.currency || 'usd',
    failure_code: invoice.attempt_count > 0 ? `attempt_${invoice.attempt_count}` : 'payment_failed',
    failure_message: invoice.billing_reason || 'Invoice payment failed',
  });
}

/**
 * Update subscription state from customer.subscription.updated event.
 */
function upsertSubscriptionFromEvent(event) {
  const sub = event.data?.object || {};
  const plan = sub.items?.data?.[0]?.plan || {};
  const price = sub.items?.data?.[0]?.price || {};

  // Normalize to monthly MRR
  let mrr = price.unit_amount || 0;
  if (price.recurring?.interval === 'year') mrr = Math.round(mrr / 12);
  if (price.recurring?.interval === 'week') mrr = mrr * 4;
  if (price.recurring?.interval === 'day') mrr = mrr * 30;

  const now = Math.floor(Date.now() / 1000);
  const pastDueSince = sub.status === 'past_due'
    ? (db.prepare(`SELECT past_due_since FROM subscriptions WHERE stripe_subscription_id = ?`).get(sub.id)?.past_due_since || now)
    : null;

  return stmts.upsertSubscription.run({
    stripe_subscription_id: sub.id,
    stripe_customer_id: sub.customer || null,
    status: sub.status,
    current_period_end: sub.current_period_end || null,
    cancel_at_period_end: sub.cancel_at_period_end ? 1 : 0,
    plan_id: plan.id || price.id || null,
    plan_nickname: plan.nickname || price.nickname || null,
    amount: price.unit_amount || 0,
    currency: price.currency || 'usd',
    mrr,
    past_due_since: pastDueSince,
  });
}

/**
 * Mark a failed payment as recovered (e.g., after invoice.payment_succeeded).
 */
function markPaymentRecovered(stripeInvoiceId) {
  return stmts.markRecovered.run({ stripe_invoice_id: stripeInvoiceId });
}

/* ───────────────────── API Helpers ───────────────────── */

function getFailedPayments(since, limit, offset) {
  const rows = stmts.getFailedPayments.all({ since, limit, offset });
  const { total } = stmts.getFailedPaymentsCount.get({ since });
  return { rows, total };
}

function getMrrAtRisk() {
  return stmts.getMrrAtRisk.get();
}

function getRecoveryStats(since) {
  return stmts.getRecoveryStats.get({ since });
}

function getEvents(since, limit, offset) {
  const rows = stmts.getEvents.all({ since, limit, offset });
  const { total } = stmts.getEventsCount.get({ since });
  return { rows, total };
}

/* ───────────────────── Init ───────────────────── */

initSchema();

module.exports = {
  db,
  storeEvent,
  storeFailedPaymentFromInvoice,
  upsertSubscriptionFromEvent,
  markPaymentRecovered,
  getFailedPayments,
  getMrrAtRisk,
  getRecoveryStats,
  getEvents,
  stmts,
};
