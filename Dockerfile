# GRYFYN API image. Used by nav.yaml (NAV's docker runtime); also runs anywhere Docker does.
# git and tar are required: GRYFYN clones repositories on its trusted side and uploads them to NAV sandboxes.
# The full bookworm image ships both (the -slim variant has neither), so the build needs no package downloads.
FROM node:24-bookworm
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
RUN npm ci --omit=dev && npm cache clean --force
COPY apps/api apps/api
ENV NODE_ENV=production GRYFYN_HOST=0.0.0.0 GRYFYN_DATA_DIR=/tmp/gryfyn
USER node
EXPOSE 10000
CMD ["node", "apps/api/src/main.ts"]
