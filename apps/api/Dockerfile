# syntax=docker/dockerfile:1.7
# SkillForge API image: runs the API (default) or the worker (`node dist/worker.js`)
# or migrations (`node dist/db/migrate-cli.js`). Build from the repository root:
#   docker build -f apps/api/Dockerfile -t skillforge-api .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @skillforge/shared build \
 && pnpm --filter @skillforge/api build \
 && pnpm --filter @skillforge/api deploy --prod --legacy /out

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
