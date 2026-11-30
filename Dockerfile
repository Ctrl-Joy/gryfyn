# GRYFYN on NAV: the API and the web UI it serves, in one image.
FROM node:24-bookworm AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --workspace @gryfyn/web --include-workspace-root
COPY apps/web apps/web
RUN npm run build -w @gryfyn/web

FROM node:24-bookworm
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
# Only the API's runtime dependencies; the UI is static files.
RUN npm ci --omit=dev --workspace @gryfyn/api && npm cache clean --force
COPY apps/api apps/api
COPY --from=web /app/apps/web/dist apps/web/dist
ENV NODE_ENV=production GRYFYN_HOST=0.0.0.0 GRYFYN_DATA_DIR=/tmp/gryfyn
USER node
EXPOSE 10000
CMD ["node", "apps/api/src/main.ts"]
