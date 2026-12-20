# COMIX-CI — images pour le VPS (API Node + site statique servi par Caddy)
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# --- construction du site (Vite) ---
FROM deps AS build
COPY . .
RUN npm run build

# --- API : les handlers du dossier api/ derrière deploy/api-server.mjs ---
FROM node:22-alpine AS api
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY api ./api
COPY lib ./lib
COPY db ./db
COPY deploy/api-server.mjs ./deploy/api-server.mjs
USER node
EXPOSE 3000
CMD ["node", "deploy/api-server.mjs"]

# --- Web : Caddy + fichiers statiques ---
FROM caddy:2-alpine AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
