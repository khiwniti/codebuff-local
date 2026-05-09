# Multi-stage Dockerfile for CodeBuff Next.js Application
# Optimized for Docker Compose and Railway deployment with Bun monorepo support

# Stage 1: Dependencies
FROM oven/bun:1.3.5 AS deps
WORKDIR /app

# Install openssl for postgres connections
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# Copy package files for entire workspace
# Note: evals/, cli/, .agents/ are excluded via .dockerignore
# so we remove them from workspaces before installing
COPY package.json bun.lock bunfig.toml ./
COPY web/package.json ./web/
COPY packages/internal/package.json ./packages/internal/
COPY packages/agent-runtime/package.json ./packages/agent-runtime/
COPY packages/billing/package.json ./packages/billing/
COPY packages/build-tools/package.json ./packages/build-tools/
COPY packages/bigquery/package.json ./packages/bigquery/
COPY packages/code-map/package.json ./packages/code-map/
COPY common/package.json ./common/
COPY sdk/package.json ./sdk/
COPY agents/package.json ./agents/
COPY scripts/package.json ./scripts/

# Remove workspaces that are excluded by .dockerignore
# (.agents, evals, cli) so bun install doesn't fail
RUN sed -i 's/".agents",//' package.json && \
    sed -i 's/"evals",//' package.json && \
    sed -i 's/"cli"//' package.json

# Install dependencies using bun
# Use --no-frozen-lockfile since we modified the workspace list above
RUN bun install --no-frozen-lockfile

# Stage 2: Builder
FROM oven/bun:1.3.5 AS builder
WORKDIR /app

# Install openssl for postgres connections
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/web/node_modules ./web/node_modules

# Copy all source files
COPY . .

# Set environment for build
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# Set CI=true so env-schema provides safe defaults for server vars
# Also provide all server env vars as dummies - they'll be overridden at runtime
ENV CI=true
ENV OPEN_ROUTER_API_KEY=placeholder_build_only
ENV OPENAI_API_KEY=placeholder_build_only
ENV ANTHROPIC_API_KEY=placeholder_build_only
ENV LINKUP_API_KEY=placeholder_build_only
ENV GRAVITY_API_KEY=placeholder_build_only
ENV PORT=3000
ENV DATABASE_URL=postgres://placeholder:5432/build
ENV CODEBUFF_GITHUB_ID=placeholder
ENV CODEBUFF_GITHUB_SECRET=placeholder
ENV NEXTAUTH_SECRET=placeholder_build_only
ENV STRIPE_SECRET_KEY=sk_test_placeholder
ENV STRIPE_WEBHOOK_SECRET_KEY=whsec_placeholder
ENV STRIPE_USAGE_PRICE_ID=price_placeholder
ENV STRIPE_TEAM_FEE_PRICE_ID=price_placeholder
ENV LOOPS_API_KEY=placeholder
ENV DISCORD_PUBLIC_KEY=placeholder
ENV DISCORD_BOT_TOKEN=placeholder
ENV DISCORD_APPLICATION_ID=placeholder

# Provide dummy values for NEXT_PUBLIC_* env vars required at build time
# These are baked into the Next.js client bundle and can be overridden at
# runtime via docker-compose environment, but the build requires valid values
ARG NEXT_PUBLIC_CB_ENVIRONMENT=dev
ARG NEXT_PUBLIC_CODEBUFF_APP_URL=http://localhost:3000
ARG NEXT_PUBLIC_SUPPORT_EMAIL=support@example.com
ARG NEXT_PUBLIC_POSTHOG_API_KEY=phc_placeholder
ARG NEXT_PUBLIC_POSTHOG_HOST_URL=https://us.i.posthog.com
ARG NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_placeholder
ARG NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL=https://billing.stripe.com/p/login/test_placeholder
ARG NEXT_PUBLIC_WEB_PORT=3000

ENV NEXT_PUBLIC_CB_ENVIRONMENT=${NEXT_PUBLIC_CB_ENVIRONMENT}
ENV NEXT_PUBLIC_CODEBUFF_APP_URL=${NEXT_PUBLIC_CODEBUFF_APP_URL}
ENV NEXT_PUBLIC_SUPPORT_EMAIL=${NEXT_PUBLIC_SUPPORT_EMAIL}
ENV NEXT_PUBLIC_POSTHOG_API_KEY=${NEXT_PUBLIC_POSTHOG_API_KEY}
ENV NEXT_PUBLIC_POSTHOG_HOST_URL=${NEXT_PUBLIC_POSTHOG_HOST_URL}
ENV NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=${NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY}
ENV NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL=${NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL}
ENV NEXT_PUBLIC_WEB_PORT=${NEXT_PUBLIC_WEB_PORT}

# Build the Next.js application
WORKDIR /app/web
RUN bun run build

# Stage 3: Runner
FROM oven/bun:1.3.5 AS runner
WORKDIR /app

# Install openssl for postgres runtime
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Create non-root user (Debian-based adduser/addgroup)
RUN groupadd --system --gid 1001 nodejs
RUN useradd --system --uid 1001 --gid nodejs nextjs

# Copy necessary files from builder
COPY --from=builder /app/web/next.config.mjs ./web/
COPY --from=builder /app/web/package.json ./web/

# Copy built Next.js files
COPY --from=builder --chown=nextjs:nodejs /app/web/.next ./web/.next
COPY --from=builder --chown=nextjs:nodejs /app/web/public ./web/public

# Copy node_modules (includes all workspace dependencies)
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/web/node_modules ./web/node_modules

# Copy workspace packages that are runtime dependencies
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/common ./common
COPY --from=builder /app/sdk ./sdk
COPY --from=builder /app/agents ./agents

# Copy Drizzle schema and migrations for runtime
COPY --from=builder /app/packages/internal/src/db ./packages/internal/src/db

# Copy root package.json for workspace resolution
COPY --from=builder /app/package.json ./

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

WORKDIR /app/web

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD bun -e "const r = await fetch('http://localhost:3000/api/healthz'); process.exit(r.status === 200 ? 0 : 1)"

# Start the application
CMD ["bun", "run", "start"]
