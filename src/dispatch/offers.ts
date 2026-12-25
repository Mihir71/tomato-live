import type { Pool, PoolClient } from 'pg';
import { lockOrder } from '../orders/lock-order.ts';
import { AppError } from '../shared/errors.ts';
import { inTransaction } from '../shared/postgres.ts';

export const SECONDS_TO_ACCEPT = 30;

type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'WITHDRAWN' | 'COMPLETED';

// Offers the order to the nearest of these riders who has a free place. The steps are in migrations/007_offers.sql.
// Returns false if none has one, or if the order no longer needs a rider.
export async function makeOffer(pool: Pool, orderId: string, nearbyRiderIds: string[]): Promise<boolean> {
  const { rows } = await pool.query<{ offered: boolean }>('SELECT make_offer($1, $2, $3) AS offered', [
    orderId,
    nearbyRiderIds,
    SECONDS_TO_ACCEPT,
  ]);
  return rows[0]!.offered;
}

// Accepting twice is fine: the second time changes nothing.
export async function acceptOffer(pool: Pool, offerId: string, riderId: string): Promise<{ order_id: string }> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ order_id: string; rider_id: string }>(
      'SELECT order_id, rider_id FROM offers WHERE id = $1',
      [offerId],
    );
    const offer = rows[0];
    if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'This offer does not exist');
    if (offer.rider_id !== riderId) throw new AppError(403, 'FORBIDDEN', 'This is not your offer');

    await lockOrder(client, offer.order_id);
    const { status, expired } = await readOffer(client, offerId);
    if (status === 'ACCEPTED' || status === 'COMPLETED') return { order_id: offer.order_id };
    if (status === 'WITHDRAWN') throw new AppError(409, 'OFFER_WITHDRAWN', 'This order was cancelled');
    if (expired) throw new AppError(409, 'OFFER_EXPIRED', `This offer was open for ${SECONDS_TO_ACCEPT} seconds and has expired`);

    // From now on, expires_at says when the rider accepted. The delay reasons need that time.
    await client.query("UPDATE offers SET status = 'ACCEPTED', expires_at = now() WHERE id = $1", [offerId]);
    await client.query('UPDATE orders SET rider_id = $2 WHERE id = $1', [offer.order_id, riderId]);
    return { order_id: offer.order_id };
  });
}

// Read this after locking the order. The clock is always the database's, so every copy of the app agrees.
// clock_timestamp() is the time right now; now() would be the time before we waited for the lock.
async function readOffer(client: PoolClient, offerId: string): Promise<{ status: OfferStatus; expired: boolean }> {
  const { rows } = await client.query<{ status: OfferStatus; expired: boolean }>(
    'SELECT status, expires_at <= clock_timestamp() AS expired FROM offers WHERE id = $1',
    [offerId],
  );
  return rows[0]!;
}

// Ends an offer that nobody accepted in time, and frees the rider's place.
export async function expireOffer(pool: Pool, orderId: string, offerId: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    await lockOrder(client, orderId);
    // The rider may have accepted, or the order may have been cancelled, while we waited for the lock.
    const { status, expired } = await readOffer(client, offerId);
    if (status === 'PENDING' && expired) await closeOffer(client, orderId, 'EXPIRED');
  });
}

// Ends the open offer of an order, if there is one, and frees the rider's place. The order must be locked.
export async function closeOffer(
  client: PoolClient,
  orderId: string,
  finalStatus: 'EXPIRED' | 'WITHDRAWN' | 'COMPLETED',
): Promise<void> {
  await client.query(
    `WITH closed AS (
       UPDATE offers SET status = $2 WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING rider_id
     )
     UPDATE riders SET load = load - 1 FROM closed WHERE riders.id = closed.rider_id`,
    [orderId, finalStatus],
  );
}

// The offers a rider can accept right now.
export async function listOffers(pool: Pool, riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
  const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()
     ORDER BY expires_at`,
    [riderId],
  );
  return rows;
}
