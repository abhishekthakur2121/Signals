# syntax=docker/dockerfile:1.7
# One image per service: docker build --target web|track|worker|migrate .
FROM node:22-bookworm-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/engagement/package.json packages/engagement/
COPY apps/web/package.json apps/web/
COPY apps/track/package.json apps/track/
COPY apps/worker/package.json apps/worker/
RUN npm ci --no-audit --no-fund

FROM deps AS source
COPY packages packages
COPY apps apps

# ── web: Next.js standalone build ──
FROM source AS web-build
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @signal/web

FROM node:22-bookworm-slim AS web
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=web-build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=web-build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

# ── Node services run TypeScript through tsx (no separate build step) ──
FROM source AS runtime
ENV NODE_ENV=production
RUN chown -R node:node /repo
USER node

FROM runtime AS track
EXPOSE 3100
CMD ["npm", "run", "start", "-w", "@signal/track"]

FROM runtime AS worker
CMD ["npm", "run", "start", "-w", "@signal/worker"]

FROM runtime AS migrate
CMD ["npm", "run", "db:migrate"]
