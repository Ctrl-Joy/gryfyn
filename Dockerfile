# syntax=docker/dockerfile:1.7
# GRYFYN API. Built and run by NAV (runtime: docker) — see nav.yaml and docs/deploy-nav.md.
# node:24-bookworm (not -slim): GRYFYN clones repositories itself, so it needs git and CA certificates.
FROM node:24-bookworm

WORKDIR /app

# Optional extra CA, for hosts behind a TLS-inspecting proxy. In NAV, add a secret file named extra-ca.crt to the
# service; NAV passes secret files to the build as BuildKit secrets. Without it this step does nothing.
RUN --mount=type=secret,id=extra-ca.crt,required=false \
    if [ -s /run/secrets/extra-ca.crt ]; then \
      cp /run/secrets/extra-ca.crt /usr/local/share/ca-certificates/extra-ca.crt && update-ca-certificates; \
    fi
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
RUN npm ci --omit=dev --no-audit --no-fund

COPY apps/api/src apps/api/src
COPY apps/api/migrations apps/api/migrations

# /var/data is GRYFYN's scratch space for clones; NAV mounts a persistent disk there (nav.yaml). Creating it here
# owned by `node` makes a fresh volume writable by the unprivileged user.
RUN mkdir -p /var/data && chown node:node /var/data
ENV NODE_ENV=production GRYFYN_HOST=0.0.0.0 GRYFYN_DATA_DIR=/var/data
USER node

# NAV injects PORT (10000 by default); GRYFYN listens on it when GRYFYN_PORT is unset.
EXPOSE 10000
CMD ["node", "apps/api/src/main.ts"]
