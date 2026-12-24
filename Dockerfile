# syntax=docker/dockerfile:1
FROM node:22-slim AS base
RUN npm install -g pnpm@12.30.1
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY scripts ./scripts
USER node
EXPOSE 3000
# Le processus de l'API ne reçoit jamais l'accès propriétaire, réservé aux migrations de pré-déploiement.
CMD ["env", "-u", "MIGRATION_DATABASE_URL", "node", "dist/main.js"]
