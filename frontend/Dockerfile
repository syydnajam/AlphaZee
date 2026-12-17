FROM node:22-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS development
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]

FROM dependencies AS build
COPY . .
RUN npm run build
ARG RELEASE_SHA=development
RUN printf '{"sha":"%s"}\n' "$RELEASE_SHA" > /app/dist/release.json

FROM caddy:2.11.9-builder-alpine AS caddy-build
# Remove the replacements once the official Caddy image ships the fixed modules.
RUN xcaddy build v2.11.9 --output /usr/bin/caddy \
    --replace golang.org/x/net=golang.org/x/net@v0.64.0 \
    --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2

FROM caddy:2.11.9-alpine AS production
ARG OS_PATCH_EPOCH=2026-12-17
RUN : "${OS_PATCH_EPOCH}" && apk upgrade --no-cache
COPY --from=caddy-build /usr/bin/caddy /usr/bin/caddy
COPY --from=build /app/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
EXPOSE 80 443
