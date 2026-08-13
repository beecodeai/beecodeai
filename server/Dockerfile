FROM node:24-bookworm-slim AS build
WORKDIR /build/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
COPY server/drizzle ./drizzle
RUN npm run build
RUN npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production BEECODEAI_SERVER_ENV=prod BEECODEAI_SERVER_HOST=0.0.0.0 BEECODEAI_SERVER_PORT=9630
WORKDIR /app
COPY --from=build /build/server/package.json ./
COPY --from=build /build/server/node_modules ./node_modules
COPY --from=build /build/server/dist ./dist
COPY --from=build /build/server/drizzle ./drizzle
RUN mkdir -p /var/lib/beecodeai-server && chown -R node:node /app /var/lib/beecodeai-server
USER node
EXPOSE 9630
VOLUME ["/var/lib/beecodeai-server"]
CMD ["node", "dist/index.js"]
