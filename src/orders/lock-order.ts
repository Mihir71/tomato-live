import type { PoolClient } from 'pg';

// Everything that changes an order or its offers locks the order first. A second change waits here
// until the first has finished, and then reads what it saved.
// Always lock the order before a rider, and only one rider at a time. Then two changes can never wait for each other.
export async function lockOrder(client: PoolClient, orderId: string): Promise<void> {
  await client.query('SELECT FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
}
