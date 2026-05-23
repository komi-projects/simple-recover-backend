/**
 * dashboard-api.js — REST API for SimpleRecover dashboard
 *
 * Provides analytics endpoints that query the local SQLite database.
 * All endpoints are read-only; data is populated by the webhook server.
 *
 * Endpoints:
 *   GET /api/health
 *   GET /api/failed-payments   ?since=days&page=&limit=
 *   GET /api/mrr-at-risk
 *   GET /api/recovery-rate     ?since=days
 *   GET /api/events            ?since=days&page=&limit=
 *   GET /api/subscriptions-at-risk
 *   GET /api/metrics/summary
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const db = require('./database');

const PORT = parseInt(process.env.API_PORT || process.env.PORT || '3002', 10);

const app = express();
app.use(cors());
app.use(express.json());

/* ───────────────────── Helpers ───────────────────── */

function daysAgo(days) {
  const d = parseInt(days || '30', 10);
  return Math.floor(Date.now() / 1000) - (d * 86400);
}

function paginate(req) {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

/* ───────────────────── Routes ───────────────────── */

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'simple-recover-api',
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /api/failed-payments
 *
 * Returns paginated list of failed payments with optional time filter.
 */
app.get('/api/failed-payments', (req, res) => {
  const since = daysAgo(req.query.since);
  const { page, limit, offset } = paginate(req);

  const { rows, total } = db.getFailedPayments(since, limit, offset);

  res.json({
    data: rows.map(r => ({
      id: r.id,
      stripe_invoice_id: r.stripe_invoice_id,
      stripe_subscription_id: r.stripe_subscription_id,
      stripe_customer_id: r.stripe_customer_id,
      amount_due: r.amount_due,
      currency: r.currency,
      failure_code: r.failure_code,
      failure_message: r.failure_message,
      status: r.status,
      recovery_attempts: r.recovery_attempts,
      recovered_at: r.recovered_at,
      created_at: r.created_at,
    })),
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
    },
  });
});

/**
 * GET /api/mrr-at-risk
 *
 * Returns the total MRR currently at risk (past_due + unpaid subscriptions).
 * Also returns total active MRR for context.
 */
app.get('/api/mrr-at-risk', (_req, res) => {
  const atRisk = db.getMrrAtRisk();
  const totalActive = db.getTotalMrr ? db.getTotalMrr() : { total_mrr: 0 };

  res.json({
    mrr_at_risk_cents: atRisk.mrr_at_risk || 0,
    mrr_at_risk_dollars: ((atRisk.mrr_at_risk || 0) / 100).toFixed(2),
    subscriptions_at_risk: atRisk.count || 0,
    total_active_mrr_cents: totalActive.total_mrr || 0,
    total_active_mrr_dollars: ((totalActive.total_mrr || 0) / 100).toFixed(2),
    at_risk_percentage: totalActive.total_mrr
      ? (((atRisk.mrr_at_risk || 0) / totalActive.total_mrr) * 100).toFixed(2)
      : '0.00',
  });
});

/**
 * GET /api/recovery-rate
 *
 * Recovery rate = recovered / total_failed over a time window.
 */
app.get('/api/recovery-rate', (req, res) => {
  const since = daysAgo(req.query.since);
  const stats = db.getRecoveryStats(since);

  const totalFailed = stats.total_failed || 0;
  const recovered = stats.recovered || 0;
  const rate = totalFailed > 0 ? ((recovered / totalFailed) * 100).toFixed(2) : '0.00';

  res.json({
    since_days: parseInt(req.query.since || '30', 10),
    total_failed: totalFailed,
    recovered,
    recovery_rate_percentage: rate,
    avg_attempts: stats.avg_attempts ? Number(stats.avg_attempts).toFixed(2) : '0.00',
  });
});

/**
 * GET /api/events
 *
 * Raw Stripe events log — useful for debugging and audit trails.
 */
app.get('/api/events', (req, res) => {
  const since = daysAgo(req.query.since);
  const { page, limit, offset } = paginate(req);

  const { rows, total } = db.getEvents(since, limit, offset);

  res.json({
    data: rows.map(r => ({
      id: r.id,
      stripe_id: r.stripe_id,
      type: r.type,
      account: r.account,
      created_at: r.created_at,
      payload: JSON.parse(r.payload),
    })),
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
    },
  });
});

/**
 * GET /api/subscriptions-at-risk
 *
 * List subscriptions in past_due or unpaid status.
 */
app.get('/api/subscriptions-at-risk', (_req, res) => {
  const rows = db.db.prepare(`
    SELECT * FROM subscriptions
    WHERE status IN ('past_due', 'unpaid')
    ORDER BY past_due_since ASC
  `).all();

  res.json({
    count: rows.length,
    data: rows.map(r => ({
      stripe_subscription_id: r.stripe_subscription_id,
      stripe_customer_id: r.stripe_customer_id,
      status: r.status,
      plan_nickname: r.plan_nickname,
      mrr_cents: r.mrr,
      mrr_dollars: (r.mrr / 100).toFixed(2),
      past_due_since: r.past_due_since,
      current_period_end: r.current_period_end,
    })),
  });
});

/**
 * GET /api/metrics/summary
 *
 * High-level KPIs for the dashboard hero section.
 */
app.get('/api/metrics/summary', (req, res) => {
  const since = daysAgo(req.query.since);

  const atRisk = db.getMrrAtRisk();
  const totalActive = db.getTotalMrr ? db.getTotalMrr() : { total_mrr: 0 };
  const recovery = db.getRecoveryStats(since);

  const totalFailed = recovery.total_failed || 0;
  const recovered = recovery.recovered || 0;
  const recoveryRate = totalFailed > 0 ? ((recovered / totalFailed) * 100).toFixed(1) : '0.0';

  // Count unique customers with failed payments in window
  const customerCount = db.db.prepare(`
    SELECT COUNT(DISTINCT stripe_customer_id) as count
    FROM failed_payments
    WHERE created_at >= ?
  `).get(since);

  res.json({
    since_days: parseInt(req.query.since || '30', 10),
    mrr_at_risk: {
      cents: atRisk.mrr_at_risk || 0,
      dollars: ((atRisk.mrr_at_risk || 0) / 100).toFixed(2),
      subscriptions: atRisk.count || 0,
    },
    total_active_mrr: {
      cents: totalActive.total_mrr || 0,
      dollars: ((totalActive.total_mrr || 0) / 100).toFixed(2),
    },
    failed_payments: {
      total: totalFailed,
      unique_customers: customerCount.count || 0,
    },
    recovery: {
      recovered_count: recovered,
      rate_percentage: recoveryRate,
      avg_attempts: recovery.avg_attempts ? Number(recovery.avg_attempts).toFixed(1) : '0.0',
    },
  });
});

/* ───────────────────── Error Handling ───────────────────── */

app.use((err, _req, res, _next) => {
  console.error('[API ERROR]', err);
  res.status(500).json({ error: 'Internal server error' });
});

/* ───────────────────── Server Start ───────────────────── */

app.listen(PORT, () => {
  console.log(`[API] Dashboard server listening on port ${PORT}`);
  console.log(`[API] Endpoints:`);
  console.log(`       GET /api/health`);
  console.log(`       GET /api/failed-payments?since=30&page=1&limit=20`);
  console.log(`       GET /api/mrr-at-risk`);
  console.log(`       GET /api/recovery-rate?since=30`);
  console.log(`       GET /api/events?since=30&page=1&limit=20`);
  console.log(`       GET /api/subscriptions-at-risk`);
  console.log(`       GET /api/metrics/summary?since=30`);
});

module.exports = app;
