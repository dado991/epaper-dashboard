# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY render/package.json render/tsconfig.json ./render/
COPY render/src ./render/src
RUN npm install --workspace=render --include-workspace-root
RUN npm run build --workspace=render

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/render/dist ./dist
COPY --from=build /app/render/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
EXPOSE 9090
CMD ["node", "dist/index.js"]
