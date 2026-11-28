# AV Fleet Data & AI Monitoring Platform
# Educational simulation for an AI system design course. Not a real autonomous driving system.

# ---- Build stage: install dependencies and build the React dashboard ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
# Build tools in case better-sqlite3 has no prebuilt binary for this platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- Runtime stage --------------------------------------------------------------
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json tsconfig.json ./
COPY server ./server
COPY shared ./shared
COPY seed ./seed
# Account commands: docker compose exec av-platform npm run createsuperuser
COPY scripts ./scripts
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "--import", "tsx", "server/index.ts"]
