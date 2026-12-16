# syntax=docker/dockerfile:1.7
# SkillForge web image: nginx serving the built React app and proxying /api to the API.
#   docker build -f apps/web/Dockerfile -t skillforge-web .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @skillforge/web build

FROM nginx:1.27-alpine
# Values for the shared nginx template (deploy/nginx/default.conf.template).
ENV API_UPSTREAM=api:3000 \
    WEB_ROOT=/usr/share/nginx/html \
    TLS_CERT_PATH=/etc/nginx/certs
COPY deploy/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 80 443
