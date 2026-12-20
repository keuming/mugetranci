#!/bin/sh
# Mise à jour du VPS : récupère le code, reconstruit, redémarre sans toucher aux certificats.
set -e
cd "$(dirname "$0")/.."
git pull --ff-only origin main
docker compose up -d --build
docker image prune -f >/dev/null
docker compose ps
