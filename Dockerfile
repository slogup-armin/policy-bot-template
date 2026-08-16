FROM node:22.23.1-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force

COPY --chown=node:node src ./src
COPY --chown=node:node bin ./bin
COPY --chown=node:node public ./public
RUN mkdir -p /app/config /var/lib/policy-bot/codex /var/lib/policy-bot/data \
  && chown -R node:node /var/lib/policy-bot

ENV NODE_ENV=production \
  DATA_DIR=/var/lib/policy-bot/data \
  PROJECTS_FILE=/app/config/projects.json \
  POLICY_BOT_CODEX_HOME=/var/lib/policy-bot/codex \
  POLICY_BOT_CODEX_ACCOUNT_ID=default \
  POLICY_BOT_ADMIN_HOST=127.0.0.1 \
  POLICY_BOT_ADMIN_PORT=5051 \
  CODEX_HOME=/var/lib/policy-bot/codex \
  TEAMS_PORT=3978

USER node
EXPOSE 3978 5051
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.TEAMS_PORT||3978)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "src/teams.mjs"]
