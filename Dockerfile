# Stage 1: install everything and turn TypeScript into JavaScript.
FROM node:22-alpine AS build
WORKDIR /app
# Package files are copied first, so a code change does not reinstall every package.
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Stage 2: the small image that really runs, without TypeScript or the test tools.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Run without administrator rights.
USER node
# Start node directly, not through npm, so it receives the stop signal.
CMD ["node", "dist/server.js"]
