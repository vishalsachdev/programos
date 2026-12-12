# Test the locked runner and proxy with loopback only. See docs/model-providers.md.
FROM node:22-slim

WORKDIR /host
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit
COPY src/ ./src/
COPY scripts/safe-artifact.* ./scripts/
RUN npm run build

WORKDIR /runner
COPY container/agent-runner/package*.json container/agent-runner/tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit
COPY container/agent-runner/src/ ./src/
RUN npm run build
COPY scripts/foundry-compatibility-*.mjs /trace/

RUN mkdir -p /workspace/group /workspace/global /workspace/ipc/input \
  && chown -R node:node /workspace /host
USER node
ENV LOG_LEVEL=fatal
ENTRYPOINT ["node", "/trace/foundry-compatibility-trace.mjs"]
