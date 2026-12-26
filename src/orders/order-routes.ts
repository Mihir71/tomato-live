import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole, type Role } from '../auth/auth.ts';
import type { Dispatcher } from '../dispatch/dispatcher.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import { limitPerUser } from '../shared/rate-limit.ts';
import type { Tracker } from '../tracking/tracker.ts';
import {
  changeStatus,
  createOrder,
  listOwnOrders,
  newOrderSchema,
  nextStatusSchema,
  orderSchema,
  ownOrderSchema,
  readOrder,
  readOwnOrder,
} from './orders.ts';

// High, because the contest's simulator may place its 150 orders per minute as one customer.
const NEW_ORDERS_PER_MINUTE = 300;
// Each open page asks 15 times, and many visitors share the test accounts.
const ORDER_LISTS_PER_MINUTE = 300;

export const orderRoutes: FastifyPluginCallbackZod<{ pool: Pool; redis: Redis; dispatcher: Dispatcher; tracker: Tracker }> = (
  app,
  { pool, redis, dispatcher, tracker },
  done,
) => {
  app.post(
    '/api/orders',
    {
      onRequest: [requireRole('customer'), limitPerUser(redis, NEW_ORDERS_PER_MINUTE)],
      schema: {
        summary: 'Place an order',
        description:
          'Prices are in rupees. The server calculates the total. ' +
          'Send a new Idempotency-Key for each order, and the same key when repeating a request: it makes only one order.',
        tags: ['Orders'],
        security: NEEDS_TOKEN,
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(255) }),
        body: newOrderSchema,
        response: {
          201: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const orderId = await createOrder(pool, request.user.id, request.headers['idempotency-key'], request.body);
      return reply.code(201).send(await readOrder(pool, orderId));
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: [requireRole('customer', 'restaurant', 'rider'), limitPerUser(redis, ORDER_LISTS_PER_MINUTE)],
      schema: {
        summary: 'List your own orders, open ones first, then the newest',
        description: 'At most 50 open and 10 finished ones. Restaurants see only paid orders. Riders see the orders they are delivering now.',
        tags: ['Orders'],
        security: NEEDS_TOKEN,
        response: {
          200: z.object({ orders: z.array(ownOrderSchema) }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async ({ user }) => ({ orders: await listOwnOrders(pool, user.id, user.role as Exclude<Role, 'admin'>) }),
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
      schema: {
        summary: 'Read one order',
        tags: ['Orders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: z.uuid() }),
        response: {
          200: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    (request) => readOwnOrder(pool, request.params.id, request.user),
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
      schema: {
        summary: 'Move an order to its next status, or cancel it',
        description:
          'The restaurant sets ACCEPTED once the order is paid, then READY. The assigned rider sets PICKED_UP, then DELIVERED. ' +
          'CANCELLED can be set by the customer while PLACED, by the restaurant until READY, and by an admin until PICKED_UP. ' +
          'A status you may never set gives 403. One you may set, but not from the current status, gives 409.',
        tags: ['Orders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: z.uuid() }),
        body: z.object({ status: nextStatusSchema }),
        response: {
          200: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await changeStatus(pool, request.params.id, request.body.status, request.user);
      await tracker.orderChanged(order.id);
      if (order.status === 'READY') await dispatcher.queueOrder(order.id);
      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') await dispatcher.wakeWaitingOrders(order.id);
      return order;
    },
  );
  done();
};
