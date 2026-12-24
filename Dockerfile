# Same Node major as CI (package.json engines floor), so what is tested is what ships.
FROM node:22-alpine AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN NEXT_OUTPUT=standalone npm run build

FROM base
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
# The base image lags behind Alpine's security fixes. Nothing at runtime needs npm or yarn,
# and their bundled packages are most of what a scanner finds.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn* /opt/yarn*

COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
# Migrations ship in the image they belong to. The app never runs them: a deployment runs
# this same image once with `node scripts/migrate.js`, as the schema owner.
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/scripts/migrate.js /app/scripts/seed-dev.js ./scripts/
COPY --from=build /app/node_modules/drizzle-orm ./node_modules/drizzle-orm

USER node
EXPOSE 3000
CMD ["node", "server.js"]
