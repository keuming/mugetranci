import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { proprietaires, syndicats, garesRoutieres, vehicules, historiqueProprietaires } from "../db/schema.js";
import { detailErreur } from "../lib/reponse.js";
import { requireAuth, agentPeutGerer } from "../lib/auth.js";
import { genererNumeroCarte } from "../lib/cards.js";
import { chercherDoublon } from "../lib/doublons.js";
import { lierCompteOrzayah, traiterPatchOrzayah, retirerChampsOrzayahServeur, normaliserCodeOrzayah, normaliserTelephone } from "../lib/orzayah.js";
import { champsImpression, gererImprimeur, gererMarquageImpression } from "../lib/impression.js";
import { nettoyerFiche } from "../lib/nettoyage.js";

function toApi(row) {
  const { photoUrl, qrPaiementUrl, ...rest } = row;
  return { ...rest, photo: photoUrl, qrPaiement: qrPaiementUrl };
}
function toDb(body) {
  body = nettoyerFiche(body);
  const { photo, qrPaiement, carteTransporteurNumero, ...rest } = body; // le numéro de carte est généré côté serveur, jamais fourni par le client
  // Dates de validité facultatives : une saisie vide n'est pas une date.
  for (const k of ["permisDateFin", "cniDateFin"]) if (k in rest) rest[k] = rest[k] || null;
  return retirerChampsOrzayahServeur({ ...rest, photoUrl: photo ?? null, qrPaiementUrl: qrPaiement ?? null, commissionMixteId: rest.commissionMixteId || null, commune: rest.commune || null, associationId: rest.associationId || null, syndicatId: rest.syndicatId || null });
}

export default async function handler(req, res) {
  const idParam = req.query.id;
  const id = Array.isArray(idParam) ? idParam[0] : idParam;
  const auth = requireAuth(req, res);
  if (!auth) return;
  // Compte imprimeur : uniquement la confirmation d'impression des cartes envoyées.
  if (auth.role === "imprimeur") return gererImprimeur(req, res, auth, proprietaires, toApi);
  // Collectif / association / commission : marquage des cartes à imprimer de son périmètre.
  if (await gererMarquageImpression(req, res, auth, proprietaires, toApi)) return;

  if (!id) {
    if (req.method === "GET") {
      let rows = await db.select().from(proprietaires);
      if (auth.role === "syndicat") {
        rows = rows.filter((p) => p.syndicatId === auth.syndicatId);
      } else if (auth.role === "commission_mixte") {
        // Vue agrégée : membres de tous les syndicats de cette commission,
        // + les transporteurs créés directement par la commission elle-même.
        const mySyndicats = await db.select().from(syndicats).where(eq(syndicats.commissionMixteId, auth.commissionMixteId));
        const mySyndicatIds = new Set(mySyndicats.map((s) => s.id));
        rows = rows.filter((p) => mySyndicatIds.has(p.syndicatId) || (p.creatorType === "commission_mixte" && p.creatorId === auth.commissionMixteId));
      } else if (auth.role === "gare") {
        rows = rows.filter((p) => p.creatorType === "gare" && p.creatorId === auth.gareRoutiereId);
      }
      return res.status(200).json(rows.map(toApi));
    }

    if (req.method === "POST") {
      const body = req.body || {};
      if (!body.nom || !body.prenoms || !body.cni) {
        return res.status(400).json({ error: "nom, prenoms et cni sont requis" });
      }
      const values = toDb(body);
      values.carteTransporteurNumero = await genererNumeroCarte(proprietaires, "T", "carteTransporteurNumero");
      if ("logo1Type" in body) { values.logo1Type = body.logo1Type || null; values.logo1Id = body.logo1Id || null; }
      if ("logo2Type" in body) { values.logo2Type = body.logo2Type || null; values.logo2Id = body.logo2Id || null; }

      // Traçabilité du créateur — déterminera l'entête affiché sur la fiche.
      if (auth.role === "syndicat") {
        values.syndicatId = auth.syndicatId;
        values.creatorType = "syndicat";
        values.creatorId = auth.syndicatId;
      } else if (auth.role === "commission_mixte") {
        values.creatorType = "commission_mixte";
        values.creatorId = auth.commissionMixteId;
      } else if (auth.role === "gare") {
        values.creatorType = "gare";
        values.creatorId = auth.gareRoutiereId;
        const [gare] = await db.select().from(garesRoutieres).where(eq(garesRoutieres.id, auth.gareRoutiereId));
        if (gare) values.syndicatId = gare.syndicatId; // compte aussi dans les effectifs du syndicat parent
      } else if (auth.role === "association") {
        values.creatorType = "association";
        values.creatorId = auth.associationId;
        values.associationId = auth.associationId;
        if (!values.syndicatId && auth.syndicatId) values.syndicatId = auth.syndicatId;
      } else if (auth.role === "agent") {
        // Un agent enrôleur agit au nom de son entité de rattachement, mais
        // il enrôle des membres de n'importe quelle association : si le
        // formulaire précise l'association du membre, elle fait foi.
        values.creatorType = auth.parentType;
        values.creatorId = auth.parentId;
        if (!body.syndicatId && auth.parentType === "syndicat") values.syndicatId = auth.parentId;
      } else {
        values.creatorType = "admin";
      }

      try {
        // Anti-doublons : CNI, permis, téléphone, compte ORZAYAH — AVANT l'enregistrement.
        const doublon = await chercherDoublon("transporteur", values);
        if (doublon) return res.status(409).json({ error: doublon });
        const [created] = await db.insert(proprietaires).values(values).returning();
        // Fin du processus d'ajout : création du compte ORZAYAH + QR du verso.
        const final = await lierCompteOrzayah(proprietaires, created);
        return res.status(201).json(toApi(final));
      } catch (err) {
        if (err.code === "23505") {
          return res.status(400).json({ error: "Un enregistrement identique existe déjà." });
        }
        console.error("POST api/proprietaires.js:", err);
        return res.status(500).json({ error: "Erreur lors de l'enregistrement du transporteur." + detailErreur(err) });
      }
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }

  async function assertOwnership() {
    if (auth.role === "admin") return true;
    const [p] = await db.select().from(proprietaires).where(eq(proprietaires.id, id));
    if (!p) { res.status(404).json({ error: "Membre introuvable" }); return false; }
    // Association : modification des fiches de SES membres (fonctions, CNI, contacts…)
    if (auth.role === "association") {
      if (p.associationId && p.associationId === auth.associationId) return true;
      res.status(403).json({ error: "Ce membre n'appartient pas à votre association." });
      return false;
    }
    if (auth.role === "commission_mixte") {
      if (p.creatorType === "commission_mixte" && p.creatorId === auth.commissionMixteId) return true;
      res.status(403).json({ error: "Vous ne pouvez modifier que les transporteurs créés par votre commission." });
      return false;
    }
    if (auth.role === "gare") {
      if (p.creatorType === "gare" && p.creatorId === auth.gareRoutiereId) return true;
      res.status(403).json({ error: "Vous ne pouvez modifier que les transporteurs créés par votre gare." });
      return false;
    }
    if (auth.role === "agent") {
      const ok = await agentPeutGerer(auth, p, async (cmId) => {
        const rows = await db.select().from(syndicats).where(eq(syndicats.commissionMixteId, cmId));
        return new Set(rows.map((s) => s.id));
      });
      if (ok) return true;
      res.status(403).json({ error: "Cet enregistrement est hors de votre périmètre." });
      return false;
    }
    if (auth.role === "syndicat") {
      if (p.syndicatId === auth.syndicatId) return true;
    }
    res.status(403).json({ error: "Ce membre n'appartient pas à votre syndicat." });
    return false;
  }

  if (req.method === "PATCH") {
    if (!(await assertOwnership())) return;

    const body = nettoyerFiche(req.body || {});
    // Une association ne peut pas faire sortir un membre de son association.
    if (auth.role === "association") { if ("associationId" in body) body.associationId = auth.associationId; }
    const patch = {};
    if ("orzayahCompte" in body) patch.orzayahCompte = normaliserCodeOrzayah(body.orzayahCompte);
    if ("orzayahTelephone" in body) patch.orzayahTelephone = normaliserTelephone(body.orzayahTelephone) || null;
    if ("photo" in body) patch.photoUrl = body.photo;
    if ("qrPaiement" in body) patch.qrPaiementUrl = body.qrPaiement;
    if ("nom" in body) patch.nom = body.nom;
    if ("prenoms" in body) patch.prenoms = body.prenoms;
    if ("numeroPermis" in body) patch.numeroPermis = body.numeroPermis;
    if ("permisDateFin" in body) patch.permisDateFin = body.permisDateFin || null;
    if ("cniDateFin" in body) patch.cniDateFin = body.cniDateFin || null;
    // CNI modifiable (correction d'une erreur de saisie) ; jamais vidée, et soumise au contrôle anti-doublons.
    if ("cni" in body && String(body.cni || "").trim()) patch.cni = String(body.cni).trim();
    if ("contact1" in body) patch.contact1 = body.contact1;
    if ("fonctionAssociation" in body) patch.fonctionAssociation = String(body.fonctionAssociation || "").trim() || null;
    if ("groupeSanguin" in body) patch.groupeSanguin = body.groupeSanguin || null;
    if ("fonction" in body) patch.fonction = String(body.fonction || "").trim() || null;
    if ("contact2" in body) patch.contact2 = body.contact2;
    if ("contact3" in body) patch.contact3 = body.contact3;
    if ("email" in body) patch.email = body.email;
    if ("ville" in body) patch.ville = body.ville;
    if ("quartier" in body) patch.quartier = body.quartier;
    if ("logo1Type" in body) { patch.logo1Type = body.logo1Type || null; patch.logo1Id = body.logo1Id || null; }
    if ("logo2Type" in body) { patch.logo2Type = body.logo2Type || null; patch.logo2Id = body.logo2Id || null; }
    if ("syndicatId" in body && body.syndicatId) patch.syndicatId = body.syndicatId;
    if ("commune" in body) patch.commune = body.commune || null;
    if ("associationId" in body) patch.associationId = body.associationId || null;
    if ("commissionMixteId" in body) patch.commissionMixteId = body.commissionMixteId || null;
    // Impression : date et lot fixés à la première impression ; envoi à l'imprimeur
    if ("carteImprimee" in body || "pretImpression" in body) {
      const [avantImpression] = await db.select().from(proprietaires).where(eq(proprietaires.id, id));
      Object.assign(patch, champsImpression(body, auth, avantImpression));
    }
    // carteTransporteurNumero n'est jamais modifiable manuellement.

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: "Aucun champ à mettre à jour" });
    }

    try {
      const [ficheActuelle] = await db.select().from(proprietaires).where(eq(proprietaires.id, id));
      const doublon = await chercherDoublon("transporteur", patch, id, ficheActuelle || null);
      // Nouvelle photo : l'ancienne sauvegarde haute résolution est retirée
      if ("photoUrl" in patch && ficheActuelle && patch.photoUrl !== ficheActuelle.photoUrl) patch.photoOriginale = null;
      if (doublon) return res.status(409).json({ error: doublon });
      const [avant] = ("orzayahCompte" in patch || "orzayahTelephone" in patch) ? await db.select().from(proprietaires).where(eq(proprietaires.id, id)) : [null];
      let [updated] = await db.update(proprietaires).set(patch).where(eq(proprietaires.id, id)).returning();
      // Changement d'association du transporteur : ses véhicules le suivent.
      if (updated && "associationId" in patch) {
        await db.update(vehicules).set({ associationId: patch.associationId }).where(eq(vehicules.proprietaireId, id));
      }
      if (updated && ("orzayahCompte" in patch || "orzayahTelephone" in patch)) updated = await traiterPatchOrzayah(proprietaires, avant, updated);
      if (!updated) return res.status(404).json({ error: "Membre introuvable" });
      return res.status(200).json(toApi(updated));
    } catch (err) {
      console.error("PATCH api/proprietaires.js:", err);
      return res.status(500).json({ error: "Erreur lors de la mise à jour." });
    }
  }

  if (req.method === "DELETE") {
    if (auth.role === "association") return res.status(403).json({ error: "La suppression est réservée au collectif et à l'administration." });
    if (!(await assertOwnership())) return;
    const [vehiculesLies, historique] = await Promise.all([
      db.select().from(vehicules).where(eq(vehicules.proprietaireId, id)),
      db.select().from(historiqueProprietaires).where(eq(historiqueProprietaires.proprietaireId, id)),
    ]);
    if (vehiculesLies.length > 0 || historique.length > 0) {
      return res.status(400).json({ error: "Impossible de supprimer ce transporteur : il a un ou plusieurs véhicules rattachés (actuellement ou dans l'historique)." });
    }
    const [deleted] = await db.delete(proprietaires).where(eq(proprietaires.id, id)).returning();
    if (!deleted) return res.status(404).json({ error: "Membre introuvable" });
    return res.status(200).json({ deleted: true });
  }

  res.setHeader("Allow", "PATCH, DELETE");
  return res.status(405).json({ error: "Méthode non autorisée" });
}
