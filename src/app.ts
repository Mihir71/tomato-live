import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { registerErrorHandling } from './errors.ts';
import { healthRoutes } from './health.ts';

// Builds the app without opening a port, so tests can use it directly.
export function buildApp(options: FastifyServerOptions = { logger: true }): FastifyInstance {
  const app = Fastify(options);

  // Zod schemas check requests, shape responses and describe the API in /docs.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Swagger must come before the routes, because it only documents routes added after it.
  app.register(swagger, {
    openapi: { info: { title: 'Tomato Live', description: 'Order dispatch and live tracking', version: '0.1.0' } },
    transform: jsonSchemaTransform,
  });
  app.register(swaggerUi, { routePrefix: '/docs' });

  app.register(healthRoutes);
  return app;
}
