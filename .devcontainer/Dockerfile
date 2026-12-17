# Dockerfile for DevContainer
FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

# Install essential packages
RUN apt-get update && apt-get install -y \
    curl \
    bash \
    git \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Set up Bun
ENV BUN_INSTALL="/home/node/.bun"
ENV PATH="$BUN_INSTALL/bin:$PATH"
RUN mkdir -p "$BUN_INSTALL" \
    && chown -R node:node "$BUN_INSTALL" \
    && su node -c "curl -fsSL https://bun.sh/install | bash -s -- bun-v1.4.5"

# Create workspace directory
WORKDIR /workspaces/dokploy

# Set up user permissions
USER node
