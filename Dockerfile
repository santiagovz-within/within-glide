FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM dependencies AS build
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_APP_URL
ARG APP_DEPLOYMENT_ID
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
# Use Webpack to avoid the Turbopack Google Fonts import-map build failure.
RUN npm run build -- --webpack && npm run build:media-job

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
# Assemble saved voiceover takes locally, without a second provider request.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=8080 \
    MALLOC_ARENA_MAX=2
RUN groupadd --system --gid 1001 nodejs \
    && useradd --system --uid 1001 --gid nodejs nextjs
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public
USER nextjs
RUN node --input-type=module -e "await import('@google-cloud/storage'); await import('@fal-ai/client'); await import('sharp');"
RUN ffmpeg -nostdin -v error -f lavfi -i anullsrc=r=44100:cl=mono -t 0.1 -c:a libmp3lame -f mp3 -y /dev/null
EXPOSE 8080
CMD ["node", "server.js"]
