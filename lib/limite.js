/* Limiteur d'essais de connexion (en memoire, par identifiant).
   Bloque un identifiant apres MAX echecs dans la fenetre : empeche de deviner
   un code PIN a 4 chiffres par essais repetes. Sur le VPS (un seul processus)
   la protection est complete ; sur Vercel elle ne vaut que par instance. */
const MAX = 10;
const FENETRE_MS = 15 * 60 * 1000;
const essais = new Map(); // cle -> { n, debut }

function purger() {
  if (essais.size < 5000) return;
  const t = Date.now();
  for (const [k, v] of essais) if (t - v.debut > FENETRE_MS) essais.delete(k);
  if (essais.size > 20000) essais.clear(); // garde-fou memoire
}
export function cleLogin(v) { return String(v || "").trim().toLowerCase().slice(0, 64); }
export function estBloque(cle) {
  const e = essais.get(cle);
  if (!e) return false;
  if (Date.now() - e.debut > FENETRE_MS) { essais.delete(cle); return false; }
  return e.n >= MAX;
}
export function noterEchec(cle) {
  purger();
  const e = essais.get(cle);
  if (!e || Date.now() - e.debut > FENETRE_MS) essais.set(cle, { n: 1, debut: Date.now() });
  else e.n += 1;
}
export function effacer(cle) { essais.delete(cle); }
