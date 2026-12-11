FROM node:24-slim

WORKDIR /app

# Copy shared plugin server/shared modules and hub service
COPY paseo-issue/package.json paseo-issue/package-lock.json ./paseo-issue/
COPY paseo-issue/shared ./paseo-issue/shared
COPY paseo-issue/server ./paseo-issue/server

COPY paseo-issue-hub/package.json paseo-issue-hub/package-lock.json ./paseo-issue-hub/
COPY paseo-issue-hub/tsconfig.json ./paseo-issue-hub/
COPY paseo-issue-hub/src ./paseo-issue-hub/src
COPY paseo-issue-hub/web ./paseo-issue-hub/web

RUN cd paseo-issue && npm ci --omit=dev --ignore-scripts || true
RUN cd paseo-issue-hub && npm ci --omit=dev

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8787

WORKDIR /app/paseo-issue-hub
CMD ["node", "src/cli.ts"]
