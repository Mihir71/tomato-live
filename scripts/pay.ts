// Pretends to be the payment provider: tells the app that an order is paid.
// Usage: npm run pay -- <order id> <amount in rupees>
// API_URL chooses another app. PAYMENT_WEBHOOK_SECRET must be the same as that app's.
import { randomUUID } from 'node:crypto';
import { signWebhook } from '../src/payments/webhook-signature.ts';

const [orderId, amount] = process.argv.slice(2);
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!orderId || !amount || !secret) {
  console.error('Usage: npm run pay -- <order id> <amount in rupees>, with PAYMENT_WEBHOOK_SECRET set in .env');
  process.exit(1);
}

const body = JSON.stringify({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amount) },
});
const sentAtSeconds = String(Math.floor(Date.now() / 1000));
const signature = signWebhook(Buffer.from(body), sentAtSeconds, secret);

const response = await fetch(`${process.env.API_URL ?? 'http://localhost:3000'}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${sentAtSeconds},v1=${signature}` },
  body,
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
