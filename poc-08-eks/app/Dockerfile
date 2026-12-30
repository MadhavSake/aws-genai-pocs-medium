# Built for linux/arm64 (Graviton nodes) by the deploy workflow:
#   docker buildx build --platform linux/arm64 \
#     --build-context docs=poc-02-rag/docs poc-08-eks/app
# The "docs" build context brings in the POC 02 policy documents used for RAG.
FROM public.ecr.aws/docker/library/node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM public.ecr.aws/docker/library/node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=docs . ./docs
# "node" user (uid 1000) from the base image; the pod also runs with a read-only root filesystem.
USER 1000:1000
EXPOSE 8080
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}
CMD ["node", "src/server.mjs"]
