/**
 * setup-products.js — Seed SimpleRecover pricing plans in Stripe
 *
 * Uses the Products and Prices APIs (both allowed with the restricted key).
 * Creates 4 plans: Free, Starter, Pro, Enterprise.
 *
 * Run: node setup-products.js
 */

require('dotenv').config();
const Stripe = require('stripe');

const STRIPE_KEY = process.env.STRIPE_TEST_KEY;

if (!STRIPE_KEY) {
  console.error('[FATAL] STRIPE_TEST_KEY not set. Check .env file.');
  process.exit(1);
}

const stripe = new Stripe(STRIPE_KEY, {
  apiVersion: '2023-10-16',
  maxNetworkRetries: 2,
});

const PLANS = [
  {
    name: 'Free',
    description: 'Track up to 10 failed payments. Basic retry logic.',
    price: 0,
    lookup_key: 'simple-recover-free',
  },
  {
    name: 'Starter',
    description: 'Up to 100 failed payments/month. Smart retry + email dunning.',
    price: 4900, // $49.00
    lookup_key: 'simple-recover-starter',
  },
  {
    name: 'Pro',
    description: 'Unlimited failed payments. Advanced dunning + analytics + Slack alerts.',
    price: 9900, // $99.00
    lookup_key: 'simple-recover-pro',
  },
  {
    name: 'Enterprise',
    description: 'Everything in Pro + dedicated support, custom integrations, SLA.',
    price: 29900, // $299.00
    lookup_key: 'simple-recover-enterprise',
  },
];

async function main() {
  console.log('[SETUP] Creating SimpleRecover pricing plans...\n');

  for (const plan of PLANS) {
    try {
      // Check if product already exists by lookup_key
      const existing = await stripe.products.list({
        lookup_keys: [plan.lookup_key],
        limit: 1,
      });

      if (existing.data.length > 0) {
        console.log(`[SKIP] Product "${plan.name}" already exists (id=${existing.data[0].id})`);
        continue;
      }

      // Create the Product
      const product = await stripe.products.create({
        name: `SimpleRecover — ${plan.name}`,
        description: plan.description,
        lookup_key: plan.lookup_key,
        metadata: {
          tier: plan.name.toLowerCase(),
          internal_name: 'simple-recover',
        },
      });

      console.log(`[PRODUCT] Created "${plan.name}" | id=${product.id}`);

      // Create the Price (recurring monthly)
      if (plan.price > 0) {
        const price = await stripe.prices.create({
          product: product.id,
          unit_amount: plan.price,
          currency: 'usd',
          recurring: { interval: 'month' },
          lookup_key: `${plan.lookup_key}-monthly`,
          metadata: {
            tier: plan.name.toLowerCase(),
          },
        });
        console.log(`[PRICE]  Created monthly price | id=${price.id} | $${(plan.price / 100).toFixed(2)}/mo`);
      } else {
        // Free tier — create a $0 price so it can still be attached to subscriptions
        const price = await stripe.prices.create({
          product: product.id,
          unit_amount: 0,
          currency: 'usd',
          recurring: { interval: 'month' },
          lookup_key: `${plan.lookup_key}-monthly`,
          metadata: {
            tier: plan.name.toLowerCase(),
          },
        });
        console.log(`[PRICE]  Created free tier price | id=${price.id}`);
      }

      console.log('');
    } catch (err) {
      console.error(`[ERROR] Failed to create "${plan.name}":`, err.message);
      if (err.type === 'StripeAuthenticationError') {
        console.error('[ERROR] Your restricted key may not have Products/Prices permissions.');
      }
    }
  }

  console.log('[SETUP] Done. Use the Price IDs above in your checkout/subscription flows.');
}

main().catch(err => {
  console.error('[FATAL]', err.message);
  process.exit(1);
});
