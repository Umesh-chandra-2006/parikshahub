# One image for every service, worker, simulator and the runner.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
RUN npx tsc -p tsconfig.json
COPY web ./web
RUN npx tsc -p web/tsconfig.json && npx vite build web

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# Dev dependencies are kept: the runner uses vitest and fast-check from this image.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY drizzle ./drizzle
COPY src ./src
COPY tests ./tests
COPY tsconfig.json vitest.config.ts ./
ENTRYPOINT ["node", "--enable-source-maps", "dist/main.js"]
