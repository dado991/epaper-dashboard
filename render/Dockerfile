# syntax=docker/dockerfile:1

# --- Build stage: compile TypeScript ---
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY render/package.json render/tsconfig.json ./render/
COPY render/src ./render/src
RUN npm install --workspace=render --include-workspace-root
RUN npm run build --workspace=render

# --- Runtime: official Puppeteer image (includes Chrome + all system deps) ---
FROM ghcr.io/puppeteer/puppeteer:latest AS runtime

# The base image sets USER pptruser and WORKDIR /home/pptruser.
# We use /home/pptruser/app for our code.
WORKDIR /home/pptruser/app
ENV NODE_ENV=production

# Puppeteer in this image already knows where Chrome is; skip redundant download.
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

COPY --chown=pptruser:pptruser --from=build /app/render/dist ./dist
COPY --chown=pptruser:pptruser --from=build /app/render/package.json ./package.json
COPY --chown=pptruser:pptruser --from=build /app/node_modules ./node_modules

EXPOSE 9090
CMD ["node", "dist/index.js"]
