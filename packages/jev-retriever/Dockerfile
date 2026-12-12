FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/jev-retriever ./packages/jev-retriever
RUN npm ci --workspace=packages/jev-retriever --include-workspace-root=false && npm --workspace=packages/jev-retriever run build
ENV JEV_HOST=0.0.0.0
ENV JEV_PORT=8788
EXPOSE 8788
CMD ["node", "packages/jev-retriever/dist/server.js"]
