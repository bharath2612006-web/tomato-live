# API, dispatch worker, simulation runner and migrations share one image;
# docker-compose picks the entry point (dist/api.js, dist/worker.js, ...).
FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter @tomato/server
COPY tsconfig.base.json ./
COPY apps/server apps/server
COPY scripts scripts
RUN pnpm --filter @tomato/server build

FROM base AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4100
RUN pnpm install --frozen-lockfile --prod --filter @tomato/server && pnpm store prune
COPY apps/server/db apps/server/db
COPY --from=build /app/apps/server/dist apps/server/dist
WORKDIR /app/apps/server
USER node
EXPOSE 4100
CMD ["node", "dist/api.js"]
