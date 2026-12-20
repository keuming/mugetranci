/* Serveur d'API COMIX-CI pour le VPS.
   Sert tels quels les handlers Vercel du dossier api/ (api/foo.js -> /api/foo,
   api/auth/login.js -> /api/auth/login) sur un serveur Node classique : aucun
   code métier n'est modifié, donc le même dépôt fonctionne sur Vercel et ici.
   Sur le VPS il n'y a plus ni limite de 4,5 Mo par réponse/requête, ni limite
   de 12 fonctions, ni limite de durée à 10/60 s. */
import http from "node:http";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ICI = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = process.env.API_DIR ? path.resolve(process.env.API_DIR) : path.resolve(ICI, "..", "api");
const PORT = Number(process.env.PORT || 3000);
const MAX_CORPS = Number(process.env.MAX_BODY_MB || 30) * 1024 * 1024; // photos en base64

const routes = new Map();
async function charger(dossier, prefixe) {
  for (const nom of readdirSync(dossier).sort()) {
    const chemin = path.join(dossier, nom);
    if (statSync(chemin).isDirectory()) { await charger(chemin, `${prefixe}/${nom}`); continue; }
    if (!nom.endsWith(".js")) continue;
    const mod = await import(pathToFileURL(chemin).href);
    if (typeof mod.default === "function") routes.set(`${prefixe}/${nom.slice(0, -3)}`, mod.default);
  }
}

function lireCorps(req) {
  return new Promise((resolve, reject) => {
    const morceaux = [];
    let taille = 0;
    let trop = false;
    req.on("data", (c) => {
      taille += c.length;
      if (taille > MAX_CORPS) { trop = true; return; }
      morceaux.push(c);
    });
    req.on("end", () => (trop ? reject(Object.assign(new Error("Requête trop volumineuse."), { statut: 413 })) : resolve(Buffer.concat(morceaux))));
    req.on("error", reject);
  });
}

function analyserCorps(req, brut) {
  if (!brut.length) return undefined;
  const type = String(req.headers["content-type"] || "").toLowerCase();
  const texte = brut.toString("utf8");
  if (type.includes("json")) {
    try { return JSON.parse(texte); }
    catch { throw Object.assign(new Error("Corps JSON invalide."), { statut: 400 }); }
  }
  if (type.includes("x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(texte));
  return texte;
}

function analyserRequete(url) {
  const query = {};
  for (const [k, v] of url.searchParams) {
    if (k in query) query[k] = [].concat(query[k], v); // ?a=1&a=2 -> tableau, comme sur Vercel
    else query[k] = v;
  }
  return query;
}

function enrichirReponse(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (donnees) => {
    const corps = Buffer.from(JSON.stringify(donnees));
    if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", corps.length);
    res.end(corps);
    return res;
  };
  res.send = (x) => {
    if (x !== null && typeof x === "object" && !Buffer.isBuffer(x)) return res.json(x);
    const corps = Buffer.isBuffer(x) ? x : Buffer.from(String(x ?? ""));
    res.setHeader("Content-Length", corps.length);
    res.end(corps);
    return res;
  };
  res.redirect = (a, b) => {
    const [code, cible] = typeof a === "number" ? [a, b] : [307, a];
    res.statusCode = code; res.setHeader("Location", cible); res.end();
    return res;
  };
}

function erreurJson(res, statut, message) {
  if (res.headersSent) { res.end(); return; }
  const corps = Buffer.from(JSON.stringify({ error: message }));
  res.statusCode = statut;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", corps.length);
  res.end(corps);
}

const serveur = http.createServer(async (req, res) => {
  const debut = Date.now();
  const url = new URL(req.url, "http://localhost");
  const chemin = url.pathname.replace(/\/+$/, "") || "/";
  res.on("finish", () => {
    if (chemin !== "/healthz") console.log(`${new Date().toISOString()} ${req.method} ${chemin} ${res.statusCode} ${Date.now() - debut}ms`);
  });
  try {
    if (chemin === "/healthz") { res.statusCode = 200; res.setHeader("Content-Type", "text/plain"); return res.end("ok"); }
    const handler = routes.get(chemin);
    if (!handler) return erreurJson(res, 404, "Route introuvable.");
    enrichirReponse(res);
    req.query = analyserRequete(url);
    req.body = analyserCorps(req, await lireCorps(req));
    await handler(req, res);
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (err && err.statut) return erreurJson(res, err.statut, err.message);
    console.error(`ERREUR ${req.method} ${chemin}:`, err);
    erreurJson(res, 500, "Erreur serveur.");
  }
});
serveur.requestTimeout = 120000;   // l'appel ORZAYAH peut durer jusqu'à 45 s
serveur.keepAliveTimeout = 65000;  // supérieur à celui du proxy (Caddy)

await charger(API_DIR, "/api");
if (!routes.size) { console.error(`Aucun handler trouvé dans ${API_DIR}`); process.exit(1); }
serveur.listen(PORT, "0.0.0.0", () => console.log(`API COMIX-CI prête sur :${PORT} (${routes.size} routes : ${[...routes.keys()].join(", ")})`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => serveur.close(() => process.exit(0)));
