# NanoClaw Agent Container
# Runs Claude Agent SDK in isolated Linux VM with browser automation

FROM node:22-slim

# Install system dependencies for Chromium
RUN apt-get update && apt-get install -y \
    chromium \
    fonts-liberation \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    libgbm1 \
    libnss3 \
    libatk-bridge2.0-0 \
    libgtk-3-0 \
    libx11-xcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libasound2 \
    libpangocairo-1.0-0 \
    libcups2 \
    libdrm2 \
    libxshmfence1 \
    curl \
    git \
    openssh-client \
    libnss-wrapper \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
    && apt-get update && apt-get install -y gh && rm -rf /var/lib/apt/lists/*

# Set Chromium path for agent-browser
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

# Package managers + global tools.
# corepack routes pnpm/yarn invocations to each repo's pinned `packageManager`
# version; `corepack install -g` bakes the fallback versions used when a repo
# pins nothing. The pnpm fallback stays on the 10.x line on purpose: pnpm 11
# moved settings out of .npmrc / npm_config_* env, so an unpinned pnpm 11
# silently ignores a repo's node-linker and this project's store-dir /
# verify-deps-before-run settings — match what developers run locally instead.
# COREPACK_HOME is world-writable so the non-root runtime user can fetch
# repo-pinned versions on demand. bun is installed for bun-based repos (not
# corepack-managed).
ENV COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_DEFAULT_TO_LATEST=0
RUN npm install -g bun agent-browser @anthropic-ai/claude-code @upstash/context7-mcp@latest @playwright/mcp@latest @playwright/test@latest vercel \
 && corepack enable \
 && corepack install -g pnpm@10.22.0 yarn@1.22.22 \
 && chmod -R a+rwX /opt/corepack
RUN npx playwright install --with-deps chromium

# Create app directory
WORKDIR /app

# Copy package files first for better caching
COPY agent-runner/package*.json ./

# Install dependencies
RUN npm install

# Copy source code
COPY agent-runner/ ./

# Build TypeScript
RUN npm run build

# Create workspace directories
RUN mkdir -p /workspace/group /workspace/global /workspace/extra /workspace/ipc/messages /workspace/ipc/tasks /workspace/ipc/input

# Create entrypoint script
# Container input (prompt, group info) is passed via stdin JSON.
# Credentials are injected by the host's credential proxy — never passed here.
# Follow-up messages arrive via IPC files in /workspace/ipc/input/
RUN printf '#!/bin/bash\nset -e\n# Inject Vercel CLI auth if token is provided\nif [ -n "$VERCEL_TOKEN" ]; then\n  mkdir -p "$HOME/.local/share/com.vercel.cli"\n  printf '"'"'{"token":"%s"}'"'"' "$VERCEL_TOKEN" > "$HOME/.local/share/com.vercel.cli/auth.json"\nfi\ncd /app && npx tsc --outDir /tmp/dist 2>&1 >&2\nln -s /app/node_modules /tmp/dist/node_modules\nchmod -R a-w /tmp/dist\ncat > /tmp/input.json\nnode /tmp/dist/index.js < /tmp/input.json\n' > /app/entrypoint.sh && chmod +x /app/entrypoint.sh

# ssh tools behind a wrapper that gives the host uid a passwd entry (/ssh).
COPY ssh-nss-wrapper.sh /usr/local/bin/ssh-nss-wrapper
RUN chmod 755 /usr/local/bin/ssh-nss-wrapper \
    && for t in ssh scp sftp ssh-keygen ssh-add; do ln -sf ssh-nss-wrapper /usr/local/bin/$t; done

# Set ownership to node user (non-root) for writable directories
RUN chown -R node:node /workspace && chmod 777 /home/node

# Switch to non-root user (required for --dangerously-skip-permissions)
USER node

# Set working directory to group workspace
WORKDIR /workspace/group

# Entry point reads JSON from stdin, outputs JSON to stdout
ENTRYPOINT ["/app/entrypoint.sh"]
