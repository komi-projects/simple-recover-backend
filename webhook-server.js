/**
 * webhook-server.js — Stripe webhook receiver for SimpleRecover
 *
 * Listens on PORT (default 3001). Receives Stripe webhooks, verifies signatures,
 * persists events to SQLite, and extracts business-relevant data.
 *
 * IMPORTANT: This server uses a RESTRICTED test key.
 *   ✅ Allowed: Events, Products, Prices, Invoices, Subscriptions
 *   ❌ Blocked: Customers, PaymentIntents, CheckoutSessions
 *
 * We work around blocked resources by relying entirely on the webhook payload
 * (which Stripe always sends complete) and storing denormalized copies locally.
 */

require('dotenv').config();
const express = require('express');
const Stripe = require('stripe');
const db = require('./database');

const PORT = parseInt(process.env.WEBHOOK_PORT || process.env.PORT || '3001', 10);
const STRIPE_KEY = process.env.STRIPE_TEST_KEY;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

if (!STRIPE_KEY) {
  console.error('[FATAL] STRIPE_TEST_KEY not set. Check .env file.');
  process.exit(1);
}
if (!WEBHOOK_SECRET) {
  console.error('[FATAL] STRIPE_WEBHOOK_SECRET not set. Needed for signature verification.');
  process.exit(1);
}

const stripe = new Stripe(STRIPE_KEY, {
  apiVersion: '2023-10-16',
  maxNetworkRetries: 2,
});

const app = express();

/**
 * Stripe requires the raw body to compute signature verification.
 * We capture it before Express JSON parsing for the /webhook route only.
 */
app.use((req, res, next) => {
  if (req.path === '/webhook') {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      req.rawBody = data;
      next();
    });
  } else {
    express.json()(req, res, next);
  }
});

/* ───────────────────── Health Check ───────────────────── */

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'simple-recover-webhook', timestamp: new Date().toISOString() });
});

/* ───────────────────── Webhook Receiver ───────────────────── */

app.post('/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, WEBHOOK_SECRET);
  } catch (err) {
    console.error(`[WEBHOOK] Signature verification failed: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`[WEBHOOK] Received ${event.type} | id=${event.id} | account=${event.account}`);

  // Always persist the raw event first (immutable log)
  try {
    db.storeEvent({
      stripe_id: event.id,
      type: event.type,
      account: event.account || null,
      payload: event,
    });
  } catch (err) {
    console.error('[DB] Failed to store event:', err.message);
    // Continue processing — don't fail the webhook or Stripe will retry
  }

  // Route to specific handlers
  try {
    switch (event.type) {
      case 'invoice.payment_failed':
        await handleInvoicePaymentFailed(event);
        break;

      case 'invoice.payment_succeeded':
        await handleInvoicePaymentSucceeded(event);
        break;

      case 'customer.subscription.updated':
        await handleSubscriptionUpdated(event);
        break;

      case 'customer.subscription.deleted':
        await handleSubscriptionDeleted(event);
        break;

      // These two are sent when the underlying PaymentIntent fails/succeeds,
      // but we already handle the invoice events above. We still log them.
      case 'payment_intent.payment_failed':
        console.log(`[WEBHOOK] payment_intent.payment_failed logged (invoice handler covers this)`);
        break;

      case 'payment_intent.succeeded':
        console.log(`[WEBHOOK] payment_intent.succeeded logged (invoice handler covers this)`);
        break;

      default:
        console.log(`[WEBHOOK] No handler for ${event.type} — event logged only`);
    }
  } catch (err) {
    console.error(`[WEBHOOK] Handler error for ${event.type}:`, err.message);
    // Return 200 so Stripe doesn't retry; we'll investigate in logs.
    // If we want Stripe to retry, return 500 here.
  }

  res.json({ received: true });
});

/* ───────────────────── Event Handlers ───────────────────── */

/**
 * invoice.payment_failed
 *
 * We can't fetch the Invoice or PaymentIntent via API (restricted),
 * but the webhook payload contains everything we need.
 */
async function handleInvoicePaymentFailed(event) {
  const invoice = event.data.object;

  // Store the failed payment record
  const result = db.storeFailedPaymentFromInvoice(event);

  // If there's a subscription, update its status to past_due
  if (invoice.subscription) {
    // We can't fetch the subscription via API, but the invoice has the sub ID.
    // The customer.subscription.updated handler will eventually update it.
    // For now, we rely on Stripe sending that event right after.
    console.log(`[HANDLER] Invoice ${invoice.id} failed for subscription ${invoice.subscription}`);
  }

  // Auto-queue a recovery attempt (retry in 24h, email now)
  // In production, this would enqueue a background job.
  console.log(`[HANDLER] Queued recovery for invoice ${invoice.id} | amount=${invoice.amount_due} ${invoice.currency}`);

  return result;
}

/**
 * invoice.payment_succeeded
 *
 * If this invoice was previously failed, mark it recovered.
 */
async function handleInvoicePaymentSucceeded(event) {
  const invoice = event.data.object;

  const existing = db.stmts.getFailedPaymentByInvoice.get({
    stripe_invoice_id: invoice.id,
  });

  if (existing) {
    db.markPaymentRecovered(invoice.id);
    console.log(`[HANDLER] Invoice ${invoice.id} recovered — marked in DB`);
  } else {
    console.log(`[HANDLER] Invoice ${invoice.id} succeeded (no prior failure record)`);
  }
}

/**
 * customer.subscription.updated
 *
 * Mirror subscription state locally. Critical for MRR-at-risk calculations.
 */
async function handleSubscriptionUpdated(event) {
  const result = db.upsertSubscriptionFromEvent(event);
  const sub = event.data.object;
  console.log(`[HANDLER] Subscription ${sub.id} updated → status=${sub.status}`);
  return result;
}

/**
 * customer.subscription.deleted
 */
async function handleSubscriptionDeleted(event) {
  const sub = event.data.object;
  // We don't delete — we update status so churn is trackable
  db.upsertSubscriptionFromEvent(event); // will set status to 'canceled'
  console.log(`[HANDLER] Subscription ${sub.id} deleted/canceled`);
}

/* ───────────────────── Server Start ───────────────────── */

app.listen(PORT, () => {
  console.log(`[WEBHOOK] Server listening on port ${PORT}`);
  console.log(`[WEBHOOK] Ready to receive Stripe events`);
  console.log(`[WEBHOOK] Restricted key mode: Customers & PaymentIntents are BLOCKED — using payload-only extraction`);
});

module.exports = app;
