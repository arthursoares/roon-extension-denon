# Modified for the TypeScript fork: compile separately and ship the notices.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY patches/ ./patches/
RUN npm ci --no-fund --no-audit

FROM deps AS build
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production ROON_AVR_DATA=/app/data/denon-marantz
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE NOTICE ./
RUN mkdir -p /app/data/denon-marantz && chown -R node:node /app/data
USER node
HEALTHCHECK --interval=20s --timeout=5s --retries=3 CMD ["node","dist/main.js","--status"]
ENTRYPOINT ["node","dist/main.js"]
CMD ["--demo"]
