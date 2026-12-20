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

## 4. Bascule d'un domaine (méthode éprouvée : find, mobile, www)
Pour CHAQUE domaine, dans cet ordre (jamais l'inverse) :
1. DNS (Hostinger) : supprimer le CNAME Vercel, créer un enregistrement **A** → IP du VPS, TTL 300.
2. Attendre que les 4 sources répondent l'IP du VPS :
   `dig @aster.dns-parking.com +short D; dig @helios.dns-parking.com +short D; dig @1.1.1.1 +short D; dig @8.8.8.8 +short D`
3. Seulement alors, ajouter le domaine à la 1re ligne de `/opt/proxy/sites/comix.caddy`, `caddy validate`, puis `caddy reload`.
   (Ajouter un domaine avant que son DNS pointe sur le VPS fait échouer la validation Let's Encrypt.)
4. Vérifier : `docker logs --since 3m proxy-caddy-1 2>&1 | grep -i D | grep -iE "obtained|error"`
   puis `curl -sSI --resolve D:443:IP https://D`.
Retour arrière : supprimer le A et recréer le CNAME vers Vercel (`7c54016681cfd2e6.vercel-dns-017.com`).

### Certificat qui n'arrive pas (constaté sur find et sur le domaine racine)
Symptôme : « authorization finalized … valid » puis « Certificate not found » (404) ou
« authorizations … not found » (403) ; Caddy ne replanifie rien. Erreurs côté Let's Encrypt.
- Un seul `caddy reload --force` quand les journaux ne montrent aucun « will retry » ;
  réussi pour find (~27 min après), mobile et www ont abouti du premier coup.
- NE PAS enchaîner les essais : limite de 5 certificats identiques par semaine et par nom.
- Si l'essai échoue : retirer le domaine du fichier, rétablir le DNS Vercel, retenter plus tard.
- Le domaine racine comix-ci.com a été migré le 20/12/2026 (DNS @ -> 46.202.131.189, certificat Let's Encrypt obtenu du premier coup après propagation complète sur 1.1.1.1, 8.8.8.8 et les serveurs de noms). Les 5 domaines sont sur le VPS ; Vercel ne sert plus que de secours.

## 5. Mises à jour
Mac : `git push`. VPS : `~/comix/deploy/update.sh`. (Vercel reçoit aussi les pushes : sans effet sur les utilisateurs.)

## 6. Exploitation
`docker compose logs -f api`, `docker compose ps`. Redémarrage automatique (`unless-stopped`).
Données dans Neon. Sauvegarder `~/comix/.env` HORS du VPS (gestionnaire de mots de passe).
Ajouter un administrateur sans afficher les PIN :
`read -rs -p "login:pin : " N; CUR=$(grep '^ADMIN_ACCOUNTS=' .env | cut -d= -f2-); sed -i '/^ADMIN_ACCOUNTS=/d' .env; printf 'ADMIN_ACCOUNTS=%s\n' "${CUR:+$CUR,}$N" >> .env; unset N CUR; docker compose up -d --force-recreate api`
