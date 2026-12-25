import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import type { Dispatcher } from '../dispatch/dispatcher.ts';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import {
  changeStatus,
  createOrder,
  isPartOfOrder,
  newOrderSchema,
  nextStatusSchema,
  orderSchema,
  readOrder,
} from './orders.ts';

export const orderRoutes: FastifyPluginCallbackZod<{ pool: Pool; dispatcher: Dispatcher }> = (
  app,
  { pool, dispatcher },
  done,
) => {
  app.post(
    '/api/orders',
    {
      onRequest: requireRole('customer'),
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
        },
      },
    },
    async (request, reply) => {
      const orderId = await createOrder(pool, request.user.id, request.headers['idempotency-key'], request.body);
      return reply.code(201).send(await readOrder(pool, orderId));
    },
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
    async (request) => {
      const order = await readOrder(pool, request.params.id);
      if (!isPartOfOrder(order, request.user)) throw new AppError(403, 'FORBIDDEN', 'This is not your order');
      return order;
    },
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
      if (order.status === 'READY') await dispatcher.queueOrder(order.id);
      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') await dispatcher.wakeWaitingOrders();
      return order;
    },
  );
  done();
};
