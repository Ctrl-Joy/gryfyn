# GRYFYN workspace image: what an agent's NAV sandbox runs. Published to ghcr.io/ctrl-joy/gryfyn-workspace by
# .github/workflows/workspace-image.yml. NAV pulls sandbox images from their registry, so the package must be public
# and its prefix allowlisted on NAV (NAV_SANDBOX_IMAGES=ghcr.io/ctrl-joy/gryfyn-workspace).
#
# Microsoft's Playwright image provides Node, git, tar, python3, Chromium/Firefox/WebKit and their system libraries.
FROM mcr.microsoft.com/playwright:v1.64.1-noble

# A C/C++ toolchain for native npm and pip packages.
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential \
 && rm -rf /var/lib/apt/lists/*

# GRYFYN's browser helper and the Playwright library it uses (the browsers are already in /ms-playwright).
WORKDIR /opt/gryfyn
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY browser.mjs ./
RUN node /opt/gryfyn/browser.mjs --self-test

ENV GRYFYN_BROWSER=/opt/gryfyn/browser.mjs

# The agent runs as an unprivileged user, not root. NAV does not set a user, so the image's USER applies to the
# keeper process and every exec. NAV mounts a fresh volume at /workspace, which Docker seeds from this directory,
# owner included. $HOME (/home/sandbox) and /tmp are tmpfs mounts.
# Docker gives a tmpfs the mode of the directory it covers, so $HOME is created sticky and world-writable here.
RUN useradd --uid 10001 --user-group --home-dir /home/sandbox --no-create-home --shell /bin/bash sandbox \
 && install -d -m 1777 /home/sandbox \
 && install -d -o sandbox -g sandbox -m 0755 /workspace
USER 10001:10001
WORKDIR /workspace
LABEL org.opencontainers.image.source="https://github.com/Ctrl-Joy/gryfyn" \
      org.opencontainers.image.description="GRYFYN agent workspace: Node, git, build tools, Playwright browsers"
