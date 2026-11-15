# ============================================
# Arturo Cerebro — Dockerfile (Multi-Stage)
# EventDriven-Knowledge-Graph (Puerto 3100)
# ============================================

# --------------------------------------------
# Etapa 1: BUILDER
# --------------------------------------------
FROM node:20-slim AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm install --omit=dev

# --------------------------------------------
# Etapa 2: RUNNER (Producción)
# --------------------------------------------
FROM node:20-slim

WORKDIR /app

# git es indispensable para que truthReconcilerService inspeccione commits ("lo ve por cámara")
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && git config --system --add safe.directory '*' \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/node_modules ./node_modules
COPY . .

RUN chown -R 1000:1000 /app

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3100/health', r => r.statusCode === 200 ? process.exit(0) : process.exit(1))"

CMD ["node", "src/index.js"]
