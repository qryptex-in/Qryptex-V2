FROM node:22-alpine

WORKDIR /app

RUN corepack enable

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/package.json
COPY packages/adapters-postgres/package.json packages/adapters-postgres/package.json
COPY packages/providers-gemini/package.json packages/providers-gemini/package.json
COPY apps/server/package.json apps/server/package.json

RUN pnpm install --filter @qryptex/server... --frozen-lockfile=false

COPY tsconfig.base.json ./
COPY prompts prompts
COPY packages/core packages/core
COPY packages/adapters-postgres packages/adapters-postgres
COPY packages/providers-gemini packages/providers-gemini
COPY apps/server apps/server

ENV NODE_ENV=production
ENV PORT=8787
ENV RUNTIME_ADAPTER=docker
ENV PROCESS_MODE=single

EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

CMD ["node", "--experimental-strip-types", "apps/server/src/main.ts"]
