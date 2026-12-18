# syntax=docker/dockerfile:1

# --- Stage 1: Build the Vue GUI ---
FROM node:25-bookworm-slim AS gui-build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY gui/package.json ./gui/
RUN npm install --workspace=gui --include-workspace-root
COPY gui/ ./gui/
RUN npm run build --workspace=gui

# --- Stage 2: Build the backend ---
FROM node:25-bookworm-slim AS build
WORKDIR /app

# Install build tools needed by native modules (better-sqlite3, argon2)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY backend/package.json backend/tsconfig.json backend/drizzle.config.ts ./backend/
COPY backend/src ./backend/src
COPY backend/drizzle ./backend/drizzle
COPY backend/static ./backend/static
RUN npm install --workspace=backend --include-workspace-root
RUN npm run build --workspace=backend

# --- Stage 3: Runtime ---
FROM node:25-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Backend compiled output
COPY --from=build /app/backend/dist ./dist
COPY --from=build /app/backend/drizzle ./drizzle
COPY --from=build /app/backend/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules

# GUI static assets (served by the backend's admin listener)
COPY --from=gui-build /app/gui/dist ./gui/dist

# Static assets for the internal render-target (fonts, icons). These are
# referenced by @font-face declarations in the rendered dashboard HTML and
# served by the internal listener at /static/. Without them, custom font
# selections (e.g. the datetime widget's font family) silently fall back to
# the browser default in the rendered image.
COPY --from=build /app/backend/static ./static

# Run as the unprivileged `node` user. /data is created and owned by it, so a
# fresh named volume mounted there inherits the right ownership.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080 8081 8082
CMD ["node", "dist/index.js"]
