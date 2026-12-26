# syntax=docker/dockerfile:1
FROM node:26.15.1-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:26.15.1-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /src/dist ./dist
COPY proto ./proto
COPY assets ./assets
COPY equix-wasm/pkg ./equix-wasm/pkg
ENV ROSE_NODE_DATA=/data
ENV ROSE_NODE_DASHBOARD_HOST=0.0.0.0
ENV ROSE_NODE_DASHBOARD_PORT=8787
ENV ROSE_NODE_GRPC_PORT=50051
ENV ROSE_NODE_DEBUG=1
EXPOSE 8787 50051
VOLUME /data
CMD ["node", "dist/bin/rose-node.js", "start"]
