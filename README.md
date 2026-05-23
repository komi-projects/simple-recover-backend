# SimpleRecover Backend

Stripe webhook receiver + dashboard API for SimpleRecover. Built around a **restricted test key** that blocks Customers, PaymentIntents, and CheckoutSessions.

## Architecture

```
Stripe ──► webhook-server.js (port 3001) ──► SQLite ──◄── dashboard-api.js (port 3002)
                │                                         │
        signature verify + persist              analytics + read-only API
```

## Files

| File | Purpose |
|------|---------|
| `webhook-server.js` | Receives Stripe webhooks, verifies signatures, stores events |
| `dashboard-api.js` | REST API for the dashboard (failed payments, MRR, recovery rate) |
| `database.js` | SQLite schema + prepared statements |
| `setup-products.js` | Seeds SimpleRecover pricing plans in Stripe |
| `.env.example` | Environment variable template |

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy and fill in environment
cp .env.example .env
# Edit .env with your STRIPE_TEST_KEY and STRIPE_WEBHOOK_SECRET

# 3. Seed Stripe products
npm run setup

# 4. Start webhook receiver
npm start

# 5. In another terminal, start API
npm run api

# Or run both together
npm run dev
```

## Webhook Configuration

In your Stripe Dashboard:
1. Go to **Developers → Webhooks**
2. Add endpoint: `https://your-domain.com/webhook`
3. Select events:
   - `invoice.payment_failed`
   - `invoice.payment_succeeded`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `payment_intent.payment_failed` (optional, logged only)
4. Copy the **Signing secret** → `STRIPE_WEBHOOK_SECRET`

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/health` | Service health |
| `GET /api/metrics/summary?since=30` | Dashboard KPIs |
| `GET /api/failed-payments?since=30&page=1&limit=20` | Paginated failures |
| `GET /api/mrr-at-risk` | MRR in past_due/unpaid |
| `GET /api/recovery-rate?since=30` | Recovery percentage |
| `GET /api/subscriptions-at-risk` | Past due subscriptions |
| `GET /api/events?since=30&page=1` | Raw webhook log |

## Restricted Key Strategy

Since the key can't read Customers or PaymentIntents via API, we extract **all data from the webhook payload itself**. Stripe sends complete objects in webhooks, so we denormalize them into our local DB and never need to fetch back.

## Deployment

### Docker (single container)

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .
EXPOSE 3001 3002
CMD ["sh", "-c", "node webhook-server.js & node dashboard-api.js"]
```

### PM2

```bash
npm install -g pm2
pm2 start webhook-server.js --name sr-webhook
pm2 start dashboard-api.js --name sr-api
pm2 save
```

## Tech Stack

- Node.js 18+
- Express
- better-sqlite3 (WAL mode)
- stripe SDK

## License

MIT
