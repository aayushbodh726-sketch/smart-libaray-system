# ==============================================================================
# Stage 1: Build Stackline Frontend (React 18 + TypeScript + Vite 6 + Tailwind)
# ==============================================================================
FROM node:20-alpine AS builder

WORKDIR /app

# Install dependencies first for optimal Docker layer caching
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy application source and build configuration
COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src

# Type-check and build production bundle into /app/dist
RUN npm run build

# ==============================================================================
# Stage 2: Production Static Server (Nginx Alpine)
# ==============================================================================
FROM nginx:1.27-alpine AS production

# Remove default Nginx site config and apply Stackline SPA config (port 3000)
RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Copy compiled production assets from builder stage
COPY --from=builder /app/dist /usr/share/nginx/html

# Prepare directories for persistent logs and optional backup archives
RUN mkdir -p /var/log/nginx /backups

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]
