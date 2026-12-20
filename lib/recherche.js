import { and, or, eq, ne, sql, inArray, ilike, isNull, lt, lte, gte } from "drizzle-orm";
import { db } from "../db/index.js";
import { signToken } from "./auth.js";
import {
  vehicules, proprietaires, chauffeurs, vehiculeChauffeurs, affectations,
  syndicats, garesRoutieres, lignes,
} from "../db/schema.js";

/* Recherche du registre pour find.comix-ci.com.
   Connexion obligatoire (tout compte sauf imprimeur), lecture seule, tout le
   registre. Aucune migration : requetes sur les colonnes existantes. */

export const FRAIS_MISE_EN_SERVICE = 5000; // FCFA, une seule fois
export const ABONNEMENT_MENSUEL = 250;     // FCFA par mois
export const JOURS_GRACE = Number(process.env.FIND_JOURS_GRACE || 15); // essai gratuit avant blocage
export const MOIS_PERMIS = [1, 3, 6, 12];
const PAY_BASE = (process.env.ORZAYAH_PUBLIC_API_URL || "https://mobilepay-v2-api.onrender.com/api/public/v1").replace(/\/+$/, "");
const RETOUR_URL = process.env.FIND_RETOUR_URL || "https://find.comix-ci.com/find";

const DOCS = [
  { cle: "visite", label: "Visite technique", col: vehicules.visiteTechniqueDateFin, champ: "visiteTechniqueDateFin" },
  { cle: "assurance", label: "Assurance", col: vehicules.assuranceAutoDateFin, champ: "assuranceAutoDateFin" },
  { cle: "vignette", label: "Vignette", col: vehicules.vignetteDateFin, champ: "vignetteDateFin" },
  { cle: "stationnement", label: "Carte de stationnement", col: vehicules.carteStationnementDateFin, champ: "carteStationnementDateFin" },
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMITE = 30;

function aujourdhui() { return new Date().toISOString().slice(0, 10); }
function jours(dateStr) {
  if (!dateStr) return null;
  const d = new Date(String(dateStr).slice(0, 10) + "T00:00:00Z").getTime();
  const t = new Date(aujourdhui() + "T00:00:00Z").getTime();
  return Math.round((d - t) / 86400000);
}
// statut : ajour | bientot (30 j) | perime | manquant
export function statutDoc(dateStr) {
  const j = jours(dateStr);
  if (j === null) return { statut: "manquant", jours: null };
  if (j < 0) return { statut: "perime", jours: j };
  if (j <= 30) return { statut: "bientot", jours: j };
  return { statut: "ajour", jours: j };
}
const docsVehicule = (v) => DOCS.map((d) => ({ cle: d.cle, label: d.label, date: v[d.champ] || null, ...statutDoc(v[d.champ]) }));

const nettoyerTexte = (s) => String(s || "").trim().replace(/[%_\\]/g, " ").replace(/\s+/g, " ").slice(0, 80);
const alphaNum = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const chiffres = (s) => String(s || "").replace(/\D/g, "");

const platNorm = sql`regexp_replace(upper(${vehicules.immatriculation}), '[^A-Z0-9]', '', 'g')`;
const tel = (col) => sql`regexp_replace(coalesce(${col}, ''), '\\D', '', 'g')`;

function condNom(mots, colNom, colPrenoms) {
  return and(...mots.map((m) => or(ilike(colNom, `%${m}%`), ilike(colPrenoms, `%${m}%`))));
}

async function idsVehiculesParTexte(q) {
  const mots = q.split(" ").filter((m) => m.length >= 2);
  const plaque = alphaNum(q);
  const num = chiffres(q);
  const conds = [];
  if (plaque.length >= 2) conds.push(sql`${platNorm} like ${"%" + plaque + "%"}`);
  const motif = `%${q}%`;
  conds.push(ilike(vehicules.carteGrise, motif), ilike(vehicules.chassis, motif),
    ilike(vehicules.numeroMacaron, motif), ilike(vehicules.numeroCarteLigne, motif),
    ilike(vehicules.nomCarteGrise, motif), ilike(vehicules.proprietaireReelNom, motif));

  // Transporteurs
  const condP = [];
  if (mots.length) condP.push(condNom(mots, proprietaires.nom, proprietaires.prenoms));
  if (num.length >= 4) condP.push(sql`${tel(proprietaires.contact1)} like ${"%" + num + "%"}`, sql`${tel(proprietaires.contact2)} like ${"%" + num + "%"}`);
  condP.push(ilike(proprietaires.carteTransporteurNumero, motif));
  const pIds = (await db.select({ id: proprietaires.id }).from(proprietaires).where(or(...condP)).limit(300)).map((r) => r.id);
  if (pIds.length) conds.push(inArray(vehicules.proprietaireId, pIds));
  if (num.length >= 4) {
    conds.push(sql`${tel(vehicules.proprietaireReelContact)} like ${"%" + num + "%"}`);
  }

  // Chauffeurs
  const condC = [];
  if (mots.length) condC.push(condNom(mots, chauffeurs.nom, chauffeurs.prenoms));
  if (num.length >= 4) condC.push(sql`${tel(chauffeurs.contact1)} like ${"%" + num + "%"}`, sql`${tel(chauffeurs.contact2)} like ${"%" + num + "%"}`, sql`${tel(chauffeurs.contact3)} like ${"%" + num + "%"}`);
  condC.push(ilike(chauffeurs.numeroCarte, motif), ilike(chauffeurs.permisNumero, motif));
  const cIds = (await db.select({ id: chauffeurs.id }).from(chauffeurs).where(or(...condC)).limit(300)).map((r) => r.id);
  if (cIds.length) {
    const liens = await db.select({ v: vehiculeChauffeurs.vehiculeId }).from(vehiculeChauffeurs)
      .where(and(eq(vehiculeChauffeurs.actif, true), inArray(vehiculeChauffeurs.chauffeurId, cIds)));
    const vIds = [...new Set(liens.map((l) => l.v))];
    if (vIds.length) conds.push(inArray(vehicules.id, vIds));
  }
  return or(...conds);
}

function condFiltreDoc(doc, etat, avant) {
  const cols = doc === "tous" ? DOCS.map((d) => d.col) : DOCS.filter((d) => d.cle === doc).map((d) => d.col);
  if (!cols.length) return null;
  const auj = aujourdhui();
  const plus30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const parCol = (c) => {
    if (etat === "nonajour") return or(isNull(c), lt(c, auj));
    if (etat === "perime") return lt(c, auj);
    if (etat === "bientot") return and(gte(c, auj), lte(c, plus30));
    if (etat === "manquant") return isNull(c);
    if (etat === "ajour") return gte(c, auj);
    return null;
  };
  const parts = [];
  for (const c of cols) {
    const base = parCol(c);
    const fin = avant ? lte(c, avant) : null;
    const m = base && fin ? and(base, fin) : (base || fin);
    if (m) parts.push(m);
  }
  if (!parts.length) return null;
  // « ajour » sur « tous » = tous les documents a jour ; sinon un seul suffit
  return etat === "ajour" && cols.length > 1 ? and(...parts) : or(...parts);
}

const nomComplet = (p) => p ? `${p.nom || ""} ${p.prenoms || ""}`.trim() : null;
const contacts = (o) => [o?.contact1, o?.contact2, o?.contact3].filter(Boolean);

async function chargerChauffeurs(vehiculeIds) {
  if (!vehiculeIds.length) return {};
  const liens = await db.select().from(vehiculeChauffeurs)
    .where(and(eq(vehiculeChauffeurs.actif, true), inArray(vehiculeChauffeurs.vehiculeId, vehiculeIds)));
  const ids = [...new Set(liens.map((l) => l.chauffeurId))];
  const lignesC = ids.length ? await db.select().from(chauffeurs).where(inArray(chauffeurs.id, ids)) : [];
  const parId = Object.fromEntries(lignesC.map((c) => [c.id, c]));
  const out = {};
  for (const l of liens) if (parId[l.chauffeurId]) (out[l.vehiculeId] ||= []).push(parId[l.chauffeurId]);
  return out;
}

// Transporteurs et chauffeurs qui correspondent a la recherche mais n'ont AUCUN
// vehicule rattache : la recherche par vehicule ne peut pas les faire apparaitre.
// Colonnes legeres uniquement (jamais les photos). Echec = liste vide, sans casser la recherche.
async function personnesSansVehicule(q) {
  try {
    const mots = q.split(" ").filter((m) => m.length >= 2);
    const num = chiffres(q);
    const motif = `%${q}%`;
    const condP = [];
    if (mots.length) condP.push(condNom(mots, proprietaires.nom, proprietaires.prenoms));
    if (num.length >= 4) condP.push(sql`${tel(proprietaires.contact1)} like ${"%" + num + "%"}`, sql`${tel(proprietaires.contact2)} like ${"%" + num + "%"}`);
    condP.push(ilike(proprietaires.carteTransporteurNumero, motif));
    const props = await db.select({
      nom: proprietaires.nom, prenoms: proprietaires.prenoms, numeroCarte: proprietaires.carteTransporteurNumero,
      contact1: proprietaires.contact1, contact2: proprietaires.contact2, ville: proprietaires.ville, quartier: proprietaires.quartier,
    }).from(proprietaires)
      .where(and(or(...condP), sql`not exists (select 1 from vehicules v where v.proprietaire_id = ${proprietaires.id})`))
      .orderBy(proprietaires.nom).limit(10);

    const condC = [];
    if (mots.length) condC.push(condNom(mots, chauffeurs.nom, chauffeurs.prenoms));
    if (num.length >= 4) condC.push(sql`${tel(chauffeurs.contact1)} like ${"%" + num + "%"}`, sql`${tel(chauffeurs.contact2)} like ${"%" + num + "%"}`, sql`${tel(chauffeurs.contact3)} like ${"%" + num + "%"}`);
    condC.push(ilike(chauffeurs.numeroCarte, motif), ilike(chauffeurs.permisNumero, motif));
    const chs = await db.select({
      nom: chauffeurs.nom, prenoms: chauffeurs.prenoms, numeroCarte: chauffeurs.numeroCarte,
      contact1: chauffeurs.contact1, contact2: chauffeurs.contact2, contact3: chauffeurs.contact3,
    }).from(chauffeurs)
      .where(and(or(...condC), sql`not exists (select 1 from vehicule_chauffeurs vc where vc.chauffeur_id = ${chauffeurs.id} and vc.actif = true)`))
      .orderBy(chauffeurs.nom).limit(10);

    return [
      ...props.map((p) => ({ type: "transporteur", nom: nomComplet(p), numeroCarte: p.numeroCarte, contacts: contacts(p), lieu: [p.quartier, p.ville].filter(Boolean).join(", ") || null })),
      ...chs.map((c) => ({ type: "chauffeur", nom: nomComplet(c), numeroCarte: c.numeroCarte, contacts: contacts(c), lieu: null })),
    ];
  } catch (err) {
    console.error("recherche sansVehicule:", err);
    return [];
  }
}

/* ============================================================
   ABONNEMENT & PAIEMENT via ORZAYAH (liens pay.orzayah.com)
   - frais de mise en service 5 000 FCFA (une fois), puis 250 FCFA / mois ;
   - essai gratuit JOURS_GRACE jours a partir de la 1re connexion ;
   - un paiement n'est JAMAIS valide sur la foi du navigateur : on
     interroge l'API ORZAYAH (GET payment-links/:slug) et on n'active
     qu'a statut SUCCESS, une seule fois (PENDING -> SUCCESS atomique).
   La cle reste cote serveur : ORZAYAH_PAY_API_KEY (sinon ORZAYAH_API_KEY).
   ============================================================ */
function cleOrzayah() { return process.env.ORZAYAH_PAY_API_KEY || process.env.ORZAYAH_API_KEY || ""; }

async function lireAcces(id) {
  return (await db.execute(sql`select nom, telephone, photo, actif, frais_payes, to_char(abonne_jusqua, 'YYYY-MM-DD') as abonne_jusqua, to_char(grace_jusqua, 'YYYY-MM-DD') as grace_jusqua from recherche_acces where id = ${id}`)).rows[0];
}
// acces = a le droit de chercher. Abonnement actif ET frais payes, ou essai en cours.
export function etatAcces(r) {
  const auj = aujourdhui();
  const abonne = !!r.abonne_jusqua && r.abonne_jusqua >= auj;
  const enGrace = !!r.grace_jusqua && r.grace_jusqua >= auj;
  return { abonne, enGrace, acces: (!!r.frais_payes && abonne) || enGrace };
}

async function appelPay(chemin, options = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(PAY_BASE + chemin, {
      ...options, signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "X-Api-Key": cleOrzayah(), ...(options.headers || {}) },
    });
    const texte = await r.text();
    let j = {}; try { j = JSON.parse(texte); } catch { /* reponse non JSON */ }
    if (!r.ok) {
      const e = new Error(`ORZAYAH ${r.status}: ${String(j.message || j.error || texte).slice(0, 200)}`);
      e.statut = r.status; throw e;
    }
    // L'API ORZAYAH emballe ses reponses : { success: true, data: {...} }
    return j && typeof j === "object" && j.data && typeof j.data === "object" ? j.data : j;
  } finally { clearTimeout(t); }
}

// Applique l'effet d'un paiement confirme, une seule fois.
async function appliquerPaiement(p) {
  const ok = (await db.execute(sql`update recherche_paiements set statut = 'SUCCESS', confirme_at = now() where id = ${p.id} and statut <> 'SUCCESS' returning id`)).rows.length > 0;
  if (!ok) return false;
  if (p.type === "frais") {
    await db.execute(sql`update recherche_acces set frais_payes = true where id = ${p.acces_id}`);
  } else {
    await db.execute(sql`update recherche_acces set abonne_jusqua = (greatest(coalesce(abonne_jusqua, current_date), current_date) + make_interval(months => ${p.mois}))::date where id = ${p.acces_id}`);
  }
  return true;
}

// Interroge ORZAYAH pour un paiement en attente et l'active si SUCCESS.
async function verifierPaiement(p) {
  if (p.statut === "SUCCESS" || !p.slug) return p.statut;
  const l = await appelPay(`/payment-links/${encodeURIComponent(p.slug)}`);
  const st = String(l.status || "PENDING").toUpperCase();
  if (st === "SUCCESS") { await appliquerPaiement(p); return "SUCCESS"; }
  // Un echec de transaction n'invalide pas le lien : le client peut reessayer sur la meme page
  // et reussir. Le paiement reste donc PENDING (et surveille) jusqu'a la fenetre de 48 h.
  return "PENDING";
}

async function gererPaiement(req, res, auth) {
  if (auth.role !== "recherche" || !auth.accesId) return res.status(403).json({ error: "Paiement réservé aux comptes de recherche." });
  try {
    await assurerTable();
    const acces = await lireAcces(auth.accesId);
    if (!acces || !acces.actif) return res.status(403).json({ error: "Compte inactif." });

    // --- Lancer un paiement
    if (req.method === "POST") {
      if (!cleOrzayah()) return res.status(503).json({ error: "Le paiement n'est pas encore activé. Contactez l'administrateur COMIX-CI." });
      const b = req.body || {};
      let type, mois, montant;
      if (b.type === "frais") {
        if (acces.frais_payes) return res.status(409).json({ error: "Les frais de mise en service sont déjà payés." });
        type = "frais"; mois = 0; montant = FRAIS_MISE_EN_SERVICE;
      } else if (b.type === "abonnement") {
        mois = Number(b.mois);
        if (!MOIS_PERMIS.includes(mois)) return res.status(400).json({ error: "Durée invalide (1, 3, 6 ou 12 mois)." });
        type = "abonnement"; montant = ABONNEMENT_MENSUEL * mois;
      } else return res.status(400).json({ error: "Type de paiement invalide." });

      // Reutilise un lien deja cree et encore valable (evite les doublons si double clic / retour arriere).
      const exist = (await db.execute(sql`select id, slug, url from recherche_paiements where acces_id = ${auth.accesId} and type = ${type} and mois = ${mois} and statut = 'PENDING' and created_at > now() - interval '20 hours' order by created_at desc limit 1`)).rows[0];
      if (exist && exist.url) return res.status(200).json({ url: exist.url, montant });

      const reference = `FIND-${String(auth.accesId).replace(/-/g, "").slice(0, 12)}-${Date.now().toString(36)}`.toUpperCase();
      const libelle = type === "frais" ? "COMIX find - frais de mise en service" : `COMIX find - abonnement ${mois} mois`;
      const lien = await appelPay("/payment-links", {
        method: "POST",
        body: JSON.stringify({
          amount: montant * 100, // centimes
          description: libelle,
          idempotencyKey: reference,
          externalReference: reference,
          returnUrl: RETOUR_URL + "?paiement=retour",
        }),
      });
      if (!lien.url || !lien.slug) throw new Error("Réponse ORZAYAH incomplète.");
      await db.execute(sql`insert into recherche_paiements (acces_id, type, mois, montant, slug, url, reference) values (${auth.accesId}, ${type}, ${mois}, ${montant}, ${lien.slug}, ${lien.url}, ${reference})`);
      return res.status(200).json({ url: lien.url, montant });
    }

    // --- Verifier les paiements en attente (appele au retour et a l'ouverture du menu)
    if (req.method === "GET") {
      const en = (await db.execute(sql`select id, acces_id, type, mois, slug, statut from recherche_paiements where acces_id = ${auth.accesId} and statut = 'PENDING' and created_at > now() - interval '48 hours' order by created_at limit 5`)).rows;
      let active = 0; const erreurs = [];
      for (const p of en) {
        try { if ((await verifierPaiement(p)) === "SUCCESS") active += 1; }
        catch (err) { erreurs.push(String(err.message || err)); }
      }
      if (erreurs.length) console.error("recherche-paiement verif:", erreurs.join(" | "));
      return res.status(200).json({ enAttente: en.length - active, actives: active, verificationImpossible: erreurs.length > 0 });
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Méthode non autorisée" });
  } catch (err) {
    console.error("recherche-paiement:", err);
    return res.status(502).json({ error: "Paiement indisponible pour le moment. Réessayez dans un instant." });
  }
}

// Profil de l'utilisateur « recherche » : lecture, photo.
async function gererProfil(req, res, auth) {
  if (auth.role !== "recherche" || !auth.accesId) return res.status(403).json({ error: "Profil réservé aux comptes de recherche." });
  try {
    await assurerTable();
    if (req.method === "POST") {
      const photo = (req.body || {}).photo;
      if (photo !== null && !(typeof photo === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(photo) && photo.length < 200000)) {
        return res.status(400).json({ error: "Photo invalide ou trop lourde." });
      }
      await db.execute(sql`update recherche_acces set photo = ${photo} where id = ${auth.accesId}`);
    } else if (req.method !== "GET") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: "Méthode non autorisée" });
    }
    const r = await lireAcces(auth.accesId);
    if (!r) return res.status(404).json({ error: "Compte introuvable." });
    const e = etatAcces(r);
    return res.status(200).json({
      nom: r.nom, telephone: r.telephone, photo: r.photo || null,
      fraisMiseEnService: FRAIS_MISE_EN_SERVICE, fraisPayes: !!r.frais_payes,
      abonnementMensuel: ABONNEMENT_MENSUEL, abonne: e.abonne, abonneJusqua: r.abonne_jusqua || null,
      graceJusqua: r.grace_jusqua || null, enGrace: e.enGrace, acces: e.acces,
      moisPermis: MOIS_PERMIS, paiementConfigure: !!cleOrzayah(),
    });
  } catch (err) {
    console.error("recherche-profil:", err);
    return res.status(500).json({ error: "Opération impossible pour le moment." });
  }
}

export async function gererRecherche(req, res, auth) {
  if (req.query.profil) return gererProfil(req, res, auth);
  if (req.query.paiement) return gererPaiement(req, res, auth);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }
  if (auth.role === "imprimeur") return res.status(403).json({ error: "Accès refusé." });
  if (auth.role === "recherche" && auth.accesId) {
    const ac = await assurerTable().then(() => lireAcces(auth.accesId)).catch(() => null);
    if (ac && !ac.actif) return res.status(403).json({ error: "Ce numéro n'a plus accès. Contactez l'administrateur COMIX-CI." });
    // Pas de blocage tant que le paiement n'est pas configure.
    if (ac && cleOrzayah() && !etatAcces(ac).acces) {
      return res.status(402).json({ error: "Abonnement requis : ouvrez le menu ☰ puis « Mon abonnement » pour payer.", abonnementRequis: true });
    }
  }
  const param = (k) => { const v = req.query[k]; return Array.isArray(v) ? v[0] : v; };

  try {
    // ---- Fiche complete d'un vehicule (photos, carte du transporteur, point focal)
    const id = param("id");
    if (id) {
      if (!UUID_RE.test(id)) return res.status(400).json({ error: "Identifiant invalide." });
      const [v] = await db.select().from(vehicules).where(eq(vehicules.id, id));
      if (!v) return res.status(404).json({ error: "Véhicule introuvable." });
      const [p] = v.proprietaireId ? await db.select().from(proprietaires).where(eq(proprietaires.id, v.proprietaireId)) : [null];
      const chs = (await chargerChauffeurs([v.id]))[v.id] || [];
      const [coll] = v.syndicatId ? await db.select({ nom: syndicats.nom, sigle: syndicats.sigle, logoUrl: syndicats.logoUrl }).from(syndicats).where(eq(syndicats.id, v.syndicatId)) : [null];
      const [aff] = await db.select().from(affectations).where(and(eq(affectations.vehiculeId, v.id), eq(affectations.actif, true)));
      let gare = null, ligne = null;
      if (aff?.gareRoutiereId) {
        [gare] = await db.select().from(garesRoutieres).where(eq(garesRoutieres.id, aff.gareRoutiereId));
        if (aff.ligneId) [ligne] = await db.select().from(lignes).where(eq(lignes.id, aff.ligneId));
      }
      const docP = (label, d) => ({ label, date: d || null, ...statutDoc(d) });
      return res.status(200).json({
        vehicule: {
          id: v.id, immatriculation: v.immatriculation, marque: v.marque, modele: v.modele, categorie: v.categorie,
          couleur: v.couleur, energie: v.energie, nombrePlaces: v.nombrePlaces, carteGrise: v.carteGrise,
          chassis: v.chassis, numeroMacaron: v.numeroMacaron, numeroCarteLigne: v.numeroCarteLigne,
          photoUrl: v.photoUrl, documents: docsVehicule(v),
        },
        transporteur: p ? {
          nom: nomComplet(p), numeroCarte: p.carteTransporteurNumero, contacts: contacts(p), photoUrl: p.photoUrl,
          fonction: p.fonction || null, ville: p.ville || null, quartier: p.quartier || null,
          collectif: coll || null,
          documents: [docP("Permis de conduire", p.permisDateFin), docP("Carte d'identité (CNI)", p.cniDateFin)],
        } : null,
        proprietaireReel: v.proprietaireReelNom ? { nom: v.proprietaireReelNom, contact: v.proprietaireReelContact } : null,
        chauffeurs: chs.map((c) => ({
          id: c.id, nom: nomComplet(c), numeroCarte: c.numeroCarte, contacts: contacts(c), photoUrl: c.photoUrl,
          permis: docP("Permis de conduire", c.permisDateFin), numeroPermis: c.permisNumero,
        })),
        pointFocal: gare ? {
          gare: gare.nom, commune: gare.commune, chefGare: gare.responsableNom, chefGareContact: gare.responsableContact,
          ligne: ligne ? `${ligne.lieuDepart} — ${ligne.lieuArrivee}` : null,
        } : null,
      });
    }

    // ---- Recherche multicritere
    const q = nettoyerTexte(param("q"));
    const doc = ["visite", "assurance", "vignette", "stationnement", "tous"].includes(param("doc")) ? param("doc") : null;
    const etat = ["nonajour", "perime", "bientot", "manquant", "ajour"].includes(param("etat")) ? param("etat") : null;
    const avantBrut = param("avant");
    const avant = avantBrut && /^\d{4}-\d{2}-\d{2}$/.test(avantBrut) ? avantBrut : null;
    const filtreDoc = doc && (etat || avant) ? condFiltreDoc(doc, etat, avant) : null;

    if (q.length < 2 && !filtreDoc) {
      return res.status(400).json({ error: "Écrivez au moins 2 lettres ou chiffres, ou choisissez un document à vérifier." });
    }
    const conds = [];
    if (q.length >= 2) conds.push(await idsVehiculesParTexte(q));
    if (filtreDoc) conds.push(filtreDoc);
    const where = and(...conds);

    const [{ total }] = await db.select({ total: sql`count(*)::int` }).from(vehicules).where(where);
    const rows = await db.select({
      id: vehicules.id, immatriculation: vehicules.immatriculation, marque: vehicules.marque, modele: vehicules.modele,
      categorie: vehicules.categorie, couleur: vehicules.couleur, proprietaireId: vehicules.proprietaireId,
      visiteTechniqueDateFin: vehicules.visiteTechniqueDateFin, assuranceAutoDateFin: vehicules.assuranceAutoDateFin,
      vignetteDateFin: vehicules.vignetteDateFin, carteStationnementDateFin: vehicules.carteStationnementDateFin,
    }).from(vehicules).where(where).orderBy(vehicules.immatriculation).limit(LIMITE);

    const pIds = [...new Set(rows.map((r) => r.proprietaireId).filter(Boolean))];
    const props = pIds.length ? await db.select({ id: proprietaires.id, nom: proprietaires.nom, prenoms: proprietaires.prenoms, contact1: proprietaires.contact1, contact2: proprietaires.contact2 }).from(proprietaires).where(inArray(proprietaires.id, pIds)) : [];
    const propParId = Object.fromEntries(props.map((p) => [p.id, p]));
    const chsParV = await chargerChauffeurs(rows.map((r) => r.id));
    const sansVehicule = q.length >= 2 && !filtreDoc ? await personnesSansVehicule(q) : [];

    return res.status(200).json({
      total, limite: LIMITE, sansVehicule,
      resultats: rows.map((r) => {
        const docs = docsVehicule(r);
        return {
          id: r.id, immatriculation: r.immatriculation,
          description: [r.marque, r.modele, r.couleur].filter(Boolean).join(" "), categorie: r.categorie,
          proprietaire: r.proprietaireId && propParId[r.proprietaireId] ? { nom: nomComplet(propParId[r.proprietaireId]), contacts: contacts(propParId[r.proprietaireId]) } : null,
          chauffeurs: (chsParV[r.id] || []).map((c) => ({ nom: nomComplet(c), contacts: contacts(c) })),
          documents: docs,
          tousAJour: docs.every((d) => d.statut === "ajour" || d.statut === "bientot"),
        };
      }),
    });
  } catch (err) {
    console.error("GET recherche:", err);
    return res.status(500).json({ error: "La recherche a échoué. Réessayez dans un instant." });
  }
}


/* ============================================================
   ACCES PAR NUMERO DE TELEPHONE (sans PIN)
   Table creee automatiquement au premier appel (aucune migration a
   lancer) et amorcee avec la liste initiale. Les administrateurs
   ajoutent / retirent des numeros depuis le tableau de bord.
   ============================================================ */
const AMORCE = [
  ["Diabaté Amidou Eric", "0140481400"], ["Losseni Diabaté", "0749942249"], ["Cisse Ahmed", "0707707015"],
  ["Soumahoro Vessou", "0707811619"], ["Diahou Jack Diomandé", "0758225144"], ["Vafoumbe Soumahoro", "0747739645"],
  ["Doumbia Siriki", "0102024066"], ["Doumbia Kassoum", "0708049514"], ["Soumahoro Lassina St", "0505031890"],
];
let tableOk = false;
async function assurerTable() {
  if (tableOk) return;
  await db.execute(sql`create table if not exists recherche_acces (
    id uuid primary key default gen_random_uuid(),
    nom varchar(160) not null,
    telephone varchar(20) not null unique,
    actif boolean not null default true,
    cree_par varchar(160),
    created_at timestamp not null default now()
  )`);
  await db.execute(sql`alter table recherche_acces add column if not exists photo text`);
  await db.execute(sql`alter table recherche_acces add column if not exists frais_payes boolean not null default false`);
  await db.execute(sql`alter table recherche_acces add column if not exists abonne_jusqua date`);
  await db.execute(sql`alter table recherche_acces add column if not exists premiere_connexion_at timestamp`);
  await db.execute(sql`alter table recherche_acces add column if not exists grace_jusqua date`);
  // Utilisateurs deja connectes avant l'activation du paiement : essai de JOURS_GRACE jours a partir de maintenant.
  await db.execute(sql`update recherche_acces set grace_jusqua = (current_date + ${JOURS_GRACE}::int) where grace_jusqua is null and premiere_connexion_at is not null`);
  await db.execute(sql`create table if not exists recherche_paiements (
    id uuid primary key default gen_random_uuid(),
    acces_id uuid not null,
    type varchar(12) not null,
    mois int not null default 0,
    montant int not null,
    slug varchar(40),
    url text,
    statut varchar(12) not null default 'PENDING',
    reference varchar(64) not null unique,
    created_at timestamp not null default now(),
    confirme_at timestamp
  )`);
  const [{ n }] = (await db.execute(sql`select count(*)::int as n from recherche_acces`)).rows;
  if (n === 0) {
    for (const [nom, t] of AMORCE) {
      await db.execute(sql`insert into recherche_acces (nom, telephone, cree_par) values (${nom}, ${t}, 'amorce') on conflict (telephone) do nothing`);
    }
  }
  tableOk = true;
}
export function normaliserTelephone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("00225")) d = d.slice(5);
  else if (d.startsWith("225") && d.length > 10) d = d.slice(3);
  return d;
}

// Public : connexion par numero seul.
export async function connexionRecherche(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Méthode non autorisée" }); }
  try {
    await assurerTable();
    const t = normaliserTelephone((req.body || {}).telephone);
    if (t.length < 8) return res.status(400).json({ error: "Écrivez votre numéro de téléphone." });
    const r = (await db.execute(sql`select id, nom, actif from recherche_acces where telephone = ${t}`)).rows[0];
    if (!r || !r.actif) return res.status(401).json({ error: "Ce numéro n'a pas accès. Demandez à l'administrateur de l'ajouter." });
    const prem = (await db.execute(sql`update recherche_acces set premiere_connexion_at = now(), grace_jusqua = coalesce(grace_jusqua, current_date + ${JOURS_GRACE}::int) where id = ${r.id} and premiere_connexion_at is null returning id`)).rows.length > 0;
    const token = signToken({ role: "recherche", accesId: r.id, nom: r.nom });
    return res.status(200).json({ token, role: "recherche", nom: r.nom, premiereFois: prem });
  } catch (err) {
    console.error("recherche-login:", err);
    return res.status(500).json({ error: "Connexion impossible pour le moment. Réessayez." });
  }
}

// Administrateur : liste / ajout / activation / suppression des numeros.
export async function gererAccesRecherche(req, res, auth) {
  if (auth.role !== "admin" && !(auth.role === "agent" && auth.parentType === "admin")) {
    return res.status(403).json({ error: "Réservé à l'administrateur général." });
  }
  try {
    await assurerTable();
    const id = Array.isArray(req.query.id) ? req.query.id[0] : req.query.id;
    if (req.method === "GET") {
      const rows = (await db.execute(sql`select id, nom, telephone, actif, created_at, frais_payes, to_char(abonne_jusqua, 'YYYY-MM-DD') as abonne_jusqua, (photo is not null) as a_photo, (premiere_connexion_at is not null) as connecte from recherche_acces order by nom`)).rows;
      return res.status(200).json(rows);
    }
    if (req.method === "POST") {
      const nom = String((req.body || {}).nom || "").trim().slice(0, 160);
      const t = normaliserTelephone((req.body || {}).telephone);
      if (!nom || t.length < 8) return res.status(400).json({ error: "Nom et numéro de téléphone requis." });
      const ex = (await db.execute(sql`select id from recherche_acces where telephone = ${t}`)).rows[0];
      if (ex) return res.status(409).json({ error: "Ce numéro est déjà dans la liste." });
      const r = (await db.execute(sql`insert into recherche_acces (nom, telephone, cree_par) values (${nom}, ${t}, ${auth.nom || auth.role}) returning id, nom, telephone, actif, created_at`)).rows[0];
      return res.status(201).json(r);
    }
    if (!id || !UUID_RE.test(id)) return res.status(400).json({ error: "Identifiant invalide." });
    if (req.method === "PATCH") {
      const b = req.body || {};
      if (typeof b.actif === "boolean") await db.execute(sql`update recherche_acces set actif = ${b.actif} where id = ${id}`);
      if (typeof b.fraisPayes === "boolean") await db.execute(sql`update recherche_acces set frais_payes = ${b.fraisPayes} where id = ${id}`);
      if (Number.isInteger(b.prolonger) && b.prolonger >= 1 && b.prolonger <= 24) {
        await db.execute(sql`update recherche_acces set abonne_jusqua = (greatest(coalesce(abonne_jusqua, current_date), current_date) + make_interval(months => ${b.prolonger}))::date where id = ${id}`);
      }
      if (b.abonneJusqua === null) await db.execute(sql`update recherche_acces set abonne_jusqua = null where id = ${id}`);
      if (typeof b.nom === "string" && b.nom.trim()) await db.execute(sql`update recherche_acces set nom = ${b.nom.trim().slice(0, 160)} where id = ${id}`);
      const r = (await db.execute(sql`select id, nom, telephone, actif, created_at, frais_payes, to_char(abonne_jusqua, 'YYYY-MM-DD') as abonne_jusqua from recherche_acces where id = ${id}`)).rows[0];
      return r ? res.status(200).json(r) : res.status(404).json({ error: "Introuvable." });
    }
    if (req.method === "DELETE") {
      await db.execute(sql`delete from recherche_acces where id = ${id}`);
      return res.status(200).json({ ok: true });
    }
    res.setHeader("Allow", "GET, POST, PATCH, DELETE");
    return res.status(405).json({ error: "Méthode non autorisée" });
  } catch (err) {
    console.error("recherche-acces:", err);
    return res.status(500).json({ error: "Opération impossible pour le moment." });
  }
}
