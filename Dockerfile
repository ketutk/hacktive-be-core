# ==============================================================================
# Stage 1: Build TypeScript (runs locally on dev machine, keeping VPS memory free)
# ==============================================================================
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY lib ./lib
COPY db ./db

RUN npm run build

# ==============================================================================
# Stage 2: Minimal Production Runtime (~150 MB, non-root, WIB tzdata included)
# ==============================================================================
FROM node:20-alpine AS runner

# Alpine omits full timezone data by default; required for TZ=Asia/Jakarta (WIB)
RUN apk add --no-cache tzdata

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=Asia/Jakarta \
    NODE_OPTIONS="--max-old-space-size=224"

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Run as non-root user
USER node
EXPOSE 3000

# Zero-dependency healthcheck using Node 20 built-in fetch
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Exec form ensures Docker forwards SIGTERM directly to Node for graceful shutdown
CMD ["node", "dist/src/server.js"]
