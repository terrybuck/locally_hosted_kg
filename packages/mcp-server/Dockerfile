FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/mcp-server/package.json packages/mcp-server/tsconfig.json ./packages/mcp-server/
COPY packages/cli/package.json packages/cli/tsconfig.json ./packages/cli/
COPY packages/kg-cli/package.json packages/kg-cli/tsconfig.json ./packages/kg-cli/

RUN npm ci --ignore-scripts

COPY packages ./packages
COPY scripts/bundle-kg-cli.mjs ./scripts/bundle-kg-cli.mjs
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/core/package.json ./packages/core/
COPY --from=builder --chown=node:node /app/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=node:node /app/packages/mcp-server/package.json ./packages/mcp-server/
COPY --from=builder --chown=node:node /app/packages/mcp-server/dist ./packages/mcp-server/dist
COPY --from=builder --chown=node:node /app/packages/kg-cli/package.json ./packages/kg-cli/
COPY --from=builder --chown=node:node /app/packages/kg-cli/dist/kg.mjs ./packages/kg-cli/dist/kg.mjs

USER node
EXPOSE 8787
CMD ["node", "packages/mcp-server/dist/index.js"]
