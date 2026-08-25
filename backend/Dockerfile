# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY backend/package.json backend/tsconfig.json backend/drizzle.config.ts ./backend/
COPY backend/src ./backend/src
COPY backend/drizzle ./backend/drizzle
RUN npm install --workspace=backend --include-workspace-root
RUN npm run build --workspace=backend

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/backend/dist ./dist
COPY --from=build /app/backend/drizzle ./drizzle
COPY --from=build /app/backend/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
EXPOSE 8080 8081
CMD ["node", "dist/index.js"]
