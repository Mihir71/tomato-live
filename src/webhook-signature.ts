import { createHmac, timingSafeEqual } from 'node:crypto';

// An old message is refused, so a copied one cannot be sent again later. The same limit as Stripe's.
const MAX_AGE_SECONDS = 5 * 60;

// t=<unix seconds>,v1=<64 hex characters>
const SIGNATURE_FORMAT = /^t=(\d+),v1=([0-9a-f]{64})$/;

export function signWebhook(rawBody: Buffer, sentAtSeconds: string, secret: string): string {
  return createHmac('sha256', secret).update(`${sentAtSeconds}.`).update(rawBody).digest('hex');
}

// True only for a recent message that was signed with our secret and not changed on the way.
export function isSignatureValid(rawBody: Buffer, signatureHeader: string, secret: string): boolean {
  const [, sentAtSeconds, signature] = SIGNATURE_FORMAT.exec(signatureHeader) ?? [];
  if (!sentAtSeconds || !signature) return false;

  // Also refuses times in the future. Two clocks may differ a little, so 5 minutes are allowed both ways.
  const ageSeconds = Date.now() / 1000 - Number(sentAtSeconds);
  if (Math.abs(ageSeconds) > MAX_AGE_SECONDS) return false;

  // timingSafeEqual always takes equally long, so an attacker cannot guess the signature one character at a time.
  const expectedSignature = signWebhook(rawBody, sentAtSeconds, secret);
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
}
