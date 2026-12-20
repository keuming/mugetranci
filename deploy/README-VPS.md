# COMIX-CI sur le VPS — guide (derrière le proxy Caddy partagé /opt/proxy)

Le VPS héberge déjà un proxy Caddy (conteneur `proxy-caddy-1`, ports 80/443, réseau Docker `web`,
sites dans `/opt/proxy/sites/*.caddy`). COMIX s'y branche comme les autres projets :
- `comix-api` : fonctions `api/` (Node), réseau interne uniquement ;
- `comix-web` : site statique + redirections, relié au réseau `web`, AUCUN port publié ;
- le proxy partagé gère le HTTPS et transmet vers `comix-web:80`.
La base reste sur Neon (aucune donnée à migrer). Aucun conteneur existant n'est modifié.

## 1. Code et secrets
```
cd ~ && git clone https://github.com/keuming/mugetranci.git comix && cd comix
cp deploy/env.example .env && chmod 600 .env && nano .env
```
`DATABASE_URL`, `JWT_SECRET`, `ORZAYAH_API_KEY` : valeurs de Vercel (projet mugetranci-j82u).
Ne jamais les coller dans une conversation. (Si JWT_SECRET est illisible : `openssl rand -hex 32`, tout le monde se reconnecte.)

## 2. Démarrer COMIX
```
docker compose up -d --build
docker compose ps        # api doit être « healthy »
```

## 3. Phase test
1. DNS : enregistrement **A** `test.comix-ci.com` → IP du VPS (46.202.131.189 d'après le commentaire du site reviewproject ; à confirmer avec `curl -4 -s ifconfig.me`).
2. `cp deploy/proxy-comix.caddy /opt/proxy/sites/comix.caddy`
3. Valider puis recharger SANS couper les autres sites :
```
docker exec proxy-caddy-1 caddy validate --config /etc/caddy/Caddyfile
docker exec proxy-caddy-1 caddy reload --config /etc/caddy/Caddyfile
```
4. Ouvrir https://test.comix-ci.com : connexion, ajout d'un transporteur avec photo, /find. (Même base Neon que la production : supprimez vos fiches de test.)
Si `validate` échoue : supprimer `/opt/proxy/sites/comix.caddy`, ne PAS recharger, et envoyer l'erreur.

## 4. Bascule
1. La veille : baisser le TTL DNS de www, mobile, find à 300 s.
2. Dans `/opt/proxy/sites/comix.caddy`, remplacer la ligne `test.comix-ci.com {` par
   `test.comix-ci.com, www.comix-ci.com, mobile.comix-ci.com, find.comix-ci.com {` ; validate + reload (comme ci-dessus).
3. DNS : supprimer les CNAME vers Vercel, créer 3 enregistrements **A** vers l'IP du VPS.
4. Vérifier www, mobile (appli installée), find. Garder Vercel 2 semaines comme secours.
Retour arrière : remettre les CNAME Vercel (`cname.vercel-dns.com`).

## 5. Mises à jour
Mac : `git push`. VPS : `~/comix/deploy/update.sh`.

## 6. Exploitation
`docker compose logs -f api`, `docker compose ps`. Redémarrage automatique (`unless-stopped`).
Données dans Neon ; gardez une copie du `.env` hors du VPS.
