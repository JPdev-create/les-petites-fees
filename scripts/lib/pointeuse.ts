// Envoi du planning vers les pointeuses (autres projets Firebase : pointeuse-lpf et pointeuse-ldpr).
// Les deux reçoivent la même chose. Les passages confirmés des Petites Fées deviennent des lignes du planning de la pointeuse
// (collection « planning ») ; l'équipe y est toujours assignée par le gestionnaire dans la pointeuse.
import { createHash } from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, type Firestore } from "firebase-admin/firestore";
import { addDays, toISODate, todayISO } from "../../src/lib/format";
import { missionTitle } from "../../src/lib/recurrence";
import type { Gite, Mission } from "../../src/lib/types";

/** Semaines envoyées à l'avance dans la pointeuse */
export const POINTEUSE_WEEKS = 6;

/** Une pointeuse qui reçoit le planning : où trouver sa clé, et où ranger son lien et son état chez Les Petites Fées. */
export type PointeuseTarget = {
  key: "lpf" | "ldpr";
  label: string;          // nom affiché (journal, paramètres)
  project: string;        // projet Firebase
  env: string;            // secret GitHub qui contient la clé du compte de service
  giteField: "pointeuseChantierId" | "ldprChantierId"; // chantier correspondant, mémorisé sur le lieu
  runField: "lastPointeuseRun" | "lastPointeuseLdprRun";
  errorField: "pointeuseError" | "pointeuseLdprError";
  fichesControle: boolean; // fiches de contrôle A1/A2/B1/G1 (seulement dans la Pointeuse LPF)
};
export const POINTEUSE_LPF: PointeuseTarget = {
  key: "lpf", label: "Pointeuse LPF", project: "pointeuse-lpf", env: "POINTEUSE_SERVICE_ACCOUNT",
  giteField: "pointeuseChantierId", runField: "lastPointeuseRun", errorField: "pointeuseError", fichesControle: true,
};
export const POINTEUSE_LDPR: PointeuseTarget = {
  key: "ldpr", label: "Pointeuse", project: "pointeuse-ldpr", env: "POINTEUSE_LDPR_SERVICE_ACCOUNT",
  giteField: "ldprChantierId", runField: "lastPointeuseLdprRun", errorField: "pointeuseLdprError", fichesControle: false,
};
export const POINTEUSES = [POINTEUSE_LPF, POINTEUSE_LDPR];

/** Clé (ou émulateur) disponible pour cette pointeuse */
export const pointeuseConfigured = (target: PointeuseTarget) => !!process.env[target.env] || !!process.env.POINTEUSE_EMULATOR;

/** Base de la pointeuse, ou null si sa clé n'est pas configurée (POINTEUSE_SERVICE_ACCOUNT, POINTEUSE_LDPR_SERVICE_ACCOUNT). */
export function initPointeuse(target: PointeuseTarget = POINTEUSE_LPF): Firestore | null {
  const appName = target.key === "lpf" ? "pointeuse" : `pointeuse-${target.key}`;
  const existing = getApps().find((a) => a.name === appName);
  if (existing) return getFirestore(existing);
  const raw = process.env[target.env];
  if (process.env.POINTEUSE_EMULATOR) return getFirestore(initializeApp({ projectId: target.key === "lpf" ? "demo-pointeuse" : `demo-${target.project}` }, appName));
  if (!raw) return null;
  const account = parseServiceAccount(raw, target.env);
  try {
    return getFirestore(initializeApp({ credential: cert(account) }, appName));
  } catch (e) {
    throw new Error(`Clé ${target.env} abîmée (${describeKeyShape(account.private_key)}). Recollez le fichier .json depuis un ordinateur. Détail : ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * Reconstruit une clé privée PEM abîmée : « \n » écrits en texte ou réels, espaces, caractères parasites,
 * « n » orphelins en fin de ligne (barre oblique perdue au copier-coller). Les clés Google font 64 caractères par ligne.
 */
export function repairPrivateKey(key: string): string {
  const m = key.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!m) return key.replace(/\\n/g, "\n");
  const label = m[1];
  // Lignes telles que collées (séparées par de vrais retours à la ligne ou par « \n » écrits en texte)
  const lines = m[2].replace(/\\n/g, "\n").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    // « n » orphelin en fin de ligne de 65 caractères : reste d'un « \n » dont la barre a disparu
    .map((l, i, all) => (l.length === 65 && l.endsWith("n") && i < all.length - 1 ? l.slice(0, 64) : l));
  const body = lines.join("").replace(/[^A-Za-z0-9+/=]/g, "");
  const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----\n`;
}

/** Forme de la clé (sans son contenu) pour diagnostiquer un collage abîmé. */
export function describeKeyShape(key: string): string {
  const m = key.match(/-----BEGIN [A-Z ]+-----([\s\S]*?)-----END/);
  if (!m) return "en-têtes BEGIN/END introuvables";
  const lines = m[1].split(/\r?\n/).filter(Boolean);
  const odd = m[1].replace(/[A-Za-z0-9+/=\s]/g, "");
  return `${lines.length} lignes, longueurs ${[...new Set(lines.map((l) => l.length))].join("/")}, ${m[1].replace(/\s/g, "").length} caractères, caractères inattendus : ${odd.length}`;
}

/**
 * Lit la clé JSON d'un compte de service en tolérant les dégâts d'un copier-coller
 * (depuis un téléphone notamment) : retours à la ligne réels dans la clé privée, « \n » doublés,
 * guillemets typographiques, espaces insécables.
 */
export function parseServiceAccount(raw: string, envName = "POINTEUSE_SERVICE_ACCOUNT"): Record<string, string> {
  let text = raw.trim().replace(/^\uFEFF/, "").replace(/[\u201C\u201D]/g, '"').replace(/\u00A0/g, " ");
  // Format « anti-téléphone » : le fichier .json entier encodé en base64, sur une seule ligne
  if (!text.startsWith("{")) {
    const decoded = Buffer.from(text.replace(/\s/g, ""), "base64").toString("utf8").trim();
    if (decoded.startsWith("{")) text = decoded;
  }
  let data: Record<string, string>;
  try {
    data = JSON.parse(text);
  } catch {
    // Retours à la ligne et tabulations réels à l'intérieur des chaînes → échappés
    let fixed = "", inString = false, escaped = false;
    for (const ch of text) {
      if (inString) {
        if (escaped) { escaped = false; fixed += ch; continue; }
        if (ch === "\\") { escaped = true; fixed += ch; continue; }
        if (ch === '"') { inString = false; fixed += ch; continue; }
        if (ch === "\n") { fixed += "\\n"; continue; }
        if (ch === "\r") continue;
        if (ch === "\t") { fixed += "\\t"; continue; }
        fixed += ch;
      } else {
        if (ch === '"') inString = true;
        fixed += ch;
      }
    }
    try {
      data = JSON.parse(fixed);
    } catch (e) {
      throw new Error(`${envName} illisible : recollez tout le contenu du fichier .json, de { à } (${e instanceof Error ? e.message : e})`);
    }
  }
  if (typeof data.private_key === "string") data.private_key = repairPrivateKey(data.private_key);
  if (data.type !== "service_account" || !data.private_key || !data.client_email) {
    throw new Error(`${envName} : ce n'est pas une clé de compte de service Firebase complète (type, private_key, client_email).`);
  }
  return data;
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const address = (g: Gite) => [g.address, [g.postalCode, g.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");

type PlanningDoc = {
  date: string; chantierId: string; chantierName: string; startTime: string; duration: number; notes: string;
  teamNames?: string[]; order?: number; source?: string; lpfMissionId?: string; lpfHash?: string;
};
type Change = { date: string; type: "ajout" | "suppression"; chantier: string; timestamp: string };

type LinkedGite = Gite & { pointeuseChantierId?: string; ldprChantierId?: string };

/** Ce qu'il faut pour relire les pointages d'une pointeuse (voir validateFromPointages) */
export type ValidationSource = {
  target: PointeuseTarget; pt: Firestore; gites: Map<string, LinkedGite>;
  chantiers: PtChantier[]; chantierFor: Map<string, { id: string; name: string }>;
};

export type PointeuseReport = {
  created: number; updated: number; deleted: number; newChantiers: string[]; fiches: string[]; fichesControle: string[]; notified: number; lines: string[];
  source: ValidationSource;
};

type PtChantier = { id: string; name: string; status: string; aliases: string[]; data: FirebaseFirestore.DocumentData };

/** Champs de la fiche chantier de la pointeuse qui viennent du lieu des Petites Fées */
type Fiche = { address: string; email: string; totalHeuresPrevues: number; fixedAppointment: string; additionalInfo: string };
const FICHE_LABELS: Record<keyof Fiche, string> = {
  address: "adresse", email: "e-mail", totalHeuresPrevues: "heures prévues", fixedAppointment: "heure habituelle", additionalInfo: "infos",
};
const KIND_LABELS: Record<Gite["kind"], string> = { GITE: "Gîte", BUREAU: "Bureau", APPARTEMENT: "Appartement", AUTRE: "Autre" };

/**
 * Fiche de contrôle proposée d'après le type et le nom du lieu (B1 bureaux, A2 parties communes, A1 commerces et autres,
 * G1 gîtes et appartements de location).
 * Posée une seule fois, sur un chantier qui n'a encore jamais eu de réglage : l'admin garde la main dans la pointeuse.
 */
export const MODELE_PAR_TYPE: Partial<Record<Gite["kind"], "A1" | "A2" | "B1" | "G1">> = { BUREAU: "B1", AUTRE: "A1", GITE: "G1", APPARTEMENT: "G1" };
// Le type du lieu ne suffit pas (beaucoup de lieux sont classés « Bureau ») : le nom l'emporte quand il est clair
const NOM_A2 = /\bcommuns?\b/; // parties communes d'immeubles
const NOM_A1 = /boulang|\bbar\b|restaurant|\bthai\b|brasserie|boutique|magasin|\bshop\b|commerce|salon|serre|garage|atelier/;
export function modeleParDefaut(g: Pick<Gite, "kind" | "name">): "A1" | "A2" | "B1" | "G1" | null {
  if (g.kind === "GITE") return "G1";
  const nom = norm(g.name).replace(/[^a-z0-9]+/g, " ");
  if (NOM_A2.test(nom)) return "A2";
  if (g.kind === "APPARTEMENT") return "G1";
  if (NOM_A1.test(nom)) return "A1";
  return MODELE_PAR_TYPE[g.kind] ?? null;
}
export function ficheControleParDefaut(g: Gite, current: FirebaseFirestore.DocumentData) {
  if (current.ficheControle !== undefined) return null; // déjà réglé (même « Pas de fiche ») : on n'y touche plus
  const modele = modeleParDefaut(g);
  return modele ? { modele, zone: "", horsPrestation: [] as number[] } : null;
}

export function ficheFromGite(g: Gite): Fiche {
  const count = (n: number, one: string, many: string) => (n ? `${n} ${n > 1 ? many : one}` : "");
  const size = [
    count(g.bedrooms, "chambre", "chambres"), count(g.bathrooms, "salle de bain", "salles de bain"),
    g.capacity ? `${g.capacity} pers.` : "", count(g.bedSets, "parure de lit", "parures de lit"), count(g.towelSets, "set de serviettes", "sets de serviettes"),
  ].filter(Boolean).join(" · ");
  const info = [
    `${KIND_LABELS[g.kind] ?? "Lieu"} des Petites Fées${g.ownerName ? ` — propriétaire : ${g.ownerName}` : ""}`,
    size,
    g.accessInfo ? `Accès : ${g.accessInfo}` : "",
    g.notes ? `Notes : ${g.notes}` : "",
  ].filter(Boolean).join("\n");
  return {
    address: address(g), email: g.ownerEmail ?? "",
    totalHeuresPrevues: Math.round(((g.durationMin ?? 0) / 60) * 2) / 2,
    fixedAppointment: g.defaultTime ?? "", additionalInfo: info,
  };
}

/**
 * Ce qu'il faut écrire sur une fiche existante : un champ est (re)rempli s'il est vide,
 * ou s'il contient encore la valeur envoyée la dernière fois (donc pas retouché par l'admin).
 */
export function fichePatch(current: FirebaseFirestore.DocumentData, fiche: Fiche): Partial<Fiche> & { lpfGiteId?: string; coordinates?: null } {
  const before = (current.lpfSynced ?? {}) as Partial<Fiche>;
  const patch: Partial<Fiche> & { coordinates?: null } = {};
  for (const key of Object.keys(fiche) as (keyof Fiche)[]) {
    const now = current[key], next = fiche[key];
    const empty = now === undefined || now === null || now === "" || now === 0;
    if (next === now || next === "" || next === 0) continue;
    if (empty || (key in before && before[key] === now)) (patch as Record<string, unknown>)[key] = next;
  }
  // Adresse changée : l'ancien point GPS ne vaut plus, la pointeuse le recalcule
  if (patch.address && current.coordinates) patch.coordinates = null;
  return patch;
}

/**
 * Synchronise les passages confirmés (aujourd'hui → +6 semaines) vers le planning de la pointeuse.
 * - Chaque passage = un document « planning/lpf_<id du passage> » (aucun doublon possible).
 * - Les champs venant des Petites Fées ne sont réécrits que s'ils ont changé de ce côté-là :
 *   une heure retouchée dans la pointeuse n'est pas écrasée à chaque passage.
 * - Passage déplacé ou annulé : la ligne suit, et l'équipe assignée reçoit la notification habituelle.
 * - Lieu sans chantier correspondant (même nom, ou nom listé dans « lpfAliases » du chantier) : le chantier y est créé.
 * - Appelée pour chaque pointeuse (target) : la Pointeuse LPF et la Pointeuse reçoivent les mêmes passages et les mêmes chantiers.
 */
export async function syncPointeuse(lpf: Firestore, pt: Firestore, dryRun = false, target: PointeuseTarget = POINTEUSE_LPF): Promise<PointeuseReport> {
  const today = todayISO();
  const until = addDays(today, POINTEUSE_WEEKS * 7);
  const t = new Date().toISOString();

  const [mSnap, gSnap, cSnap, pSnap, uSnap] = await Promise.all([
    lpf.collection("missions").where("date", ">=", today).where("date", "<=", until).get(),
    lpf.collection("gites").get(),
    pt.collection("chantiers").get(),
    // Seulement à partir d'aujourd'hui : l'historique n'est jamais modifié, inutile de le relire (quota Firebase)
    pt.collection("planning").where("date", ">=", today).get(),
    pt.collection("users").get(),
  ]);
  const gites = new Map(gSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() } as LinkedGite]));
  // lpfAliases : autres noms du chantier côté Petites Fées (ex. « EVERCAR » dans la pointeuse = « Evercare » chez LPF)
  const chantiers: PtChantier[] = cSnap.docs.map((d) => ({
    id: d.id, name: String(d.data().name ?? ""), status: d.data().status as string,
    aliases: (Array.isArray(d.data().lpfAliases) ? d.data().lpfAliases : []).map(String) as string[],
    data: d.data(),
  }));
  // L'équipe est notée par nom : nom du compte, ou nom d'un de ses profils (la Pointeuse : un compte, plusieurs profils)
  const userIdByName = new Map<string, string>();
  for (const d of uSnap.docs) {
    const profiles: unknown[] = Array.isArray(d.data().profiles) ? d.data().profiles : [];
    for (const name of [d.data().displayName, ...profiles]) if (name && !userIdByName.has(String(name))) userIdByName.set(String(name), d.id);
  }
  const chantierFor = new Map<string, { id: string; name: string }>();
  const report: PointeuseReport = {
    created: 0, updated: 0, deleted: 0, newChantiers: [], fiches: [], fichesControle: [], notified: 0, lines: [],
    source: { target, pt, gites, chantiers, chantierFor },
  };

  // Lieu des Petites Fées → chantier de la pointeuse (lien mémorisé sur le lieu, sinon même nom).
  // La fiche du chantier reprend les données du lieu (adresse, propriétaire, durée, accès…).
  // create = false : seulement compléter une fiche existante (jamais de nouveau chantier pour un lieu sans passage)
  async function resolve(g: LinkedGite): Promise<{ id: string; name: string }>;
  async function resolve(g: LinkedGite, create: false): Promise<{ id: string; name: string } | null>;
  async function resolve(g: LinkedGite, create = true) {
    if (chantierFor.has(g.id)) return chantierFor.get(g.id)!;
    let c = chantiers.find((x) => x.id === g[target.giteField])
      ?? chantiers.filter((x) => norm(x.name) === norm(g.name) || x.aliases.some((a) => norm(a) === norm(g.name)))
        .sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))[0];
    const fiche = ficheFromGite(g);
    if (!c && !create) return null;
    const ficheControle = target.fichesControle ? ficheControleParDefaut(g, c?.data ?? {}) : null;
    if (ficheControle) report.fichesControle.push(`${c?.name ?? g.name} (${KIND_LABELS[g.kind]}) : fiche ${ficheControle.modele}`);
    if (!c) {
      report.newChantiers.push(g.name);
      if (dryRun) c = { id: `(nouveau) ${g.name}`, name: g.name, status: "active", aliases: [], data: {} };
      else {
        const ref = await pt.collection("chantiers").add({
          name: g.name, ...fiche, timeWindowStart: "", timeWindowEnd: "",
          isHideable: false, keyboxCodes: [], coordinates: null, lpfGiteId: g.id, lpfSynced: fiche,
          status: "active", source: "lpf", createdAt: FieldValue.serverTimestamp(),
          ...(ficheControle ? { ficheControle } : {}),
        });
        c = { id: ref.id, name: g.name, status: "active", aliases: [], data: {} };
        chantiers.push(c);
      }
    } else {
      // Fiche existante : on complète ce qui est vide, et on suit les changements faits chez LPF,
      // sans jamais écraser ce que l'admin a modifié lui-même dans la pointeuse.
      const patch: ReturnType<typeof fichePatch> & { ficheControle?: object } = fichePatch(c.data, fiche);
      if (c.data.lpfGiteId !== g.id) patch.lpfGiteId = g.id;
      if (ficheControle) { patch.ficheControle = ficheControle; c.data.ficheControle = ficheControle; }
      if (Object.keys(patch).length) {
        report.fiches.push(`${c.name} : ${[...Object.keys(patch).filter((k) => k in fiche).map((k) => FICHE_LABELS[k as keyof Fiche]), ...(patch.ficheControle ? ["fiche de contrôle"] : [])].join(", ") || "lien"}`);
        if (!dryRun) await pt.collection("chantiers").doc(c.id).update({ ...patch, lpfSynced: fiche, updatedAt: FieldValue.serverTimestamp() });
      }
    }
    if (!dryRun && g[target.giteField] !== c.id) await lpf.collection("gites").doc(g.id).update({ [target.giteField]: c.id });
    chantierFor.set(g.id, c);
    return c;
  }

  // Fiches existantes complétées pour chaque lieu actif ; un chantier n'est créé que pour un lieu avec un passage
  for (const g of gites.values()) if (g.active !== false) await resolve(g, false);

  // Planning voulu
  const wanted = new Map<string, PlanningDoc>();
  for (const d of mSnap.docs) {
    const m = { id: d.id, ...d.data() } as Mission;
    if (m.status !== "CONFIRMED" && m.status !== "DONE") continue;
    const g = gites.get(m.giteId);
    if (!g) continue;
    const c = await resolve(g);
    const notes = [m.urgent ? "⚡ Urgent" : "", m.extraLinen ? "Linge supplémentaire" : "", m.ownerNote ?? ""].filter(Boolean).join(" · ");
    const data: PlanningDoc = {
      date: m.date, chantierId: c.id, chantierName: missionTitle(m), startTime: m.time ?? "",
      duration: Math.round(((g.durationMin ?? 0) / 60) * 2) / 2, notes, source: "lpf", lpfMissionId: m.id,
    };
    data.lpfHash = createHash("sha1").update(JSON.stringify([data.date, data.chantierId, data.chantierName, data.startTime, data.duration, data.notes])).digest("hex").slice(0, 16);
    wanted.set(`lpf_${m.id}`, data);
  }

  // Comparaison avec la pointeuse
  const writes: ((b: FirebaseFirestore.WriteBatch) => void)[] = [];
  const changes = new Map<string, Change[]>();
  const notify = (team: string[] | undefined, c: Omit<Change, "timestamp">) => {
    for (const name of team ?? []) {
      const uid = userIdByName.get(name);
      if (uid) changes.set(uid, [...(changes.get(uid) ?? []), { ...c, timestamp: t }]);
    }
  };
  const current = new Map(pSnap.docs.filter((d) => d.data().source === "lpf").map((d) => [d.id, d.data() as PlanningDoc]));
  for (const [id, data] of wanted) {
    const cur = current.get(id);
    const ref = pt.collection("planning").doc(id);
    if (!cur) {
      writes.push((b) => b.set(ref, { ...data, teamNames: [], order: 100, createdAt: FieldValue.serverTimestamp() }));
      report.created++;
      report.lines.push(`+ ${data.date} ${data.chantierName}${data.startTime ? ` ${data.startTime}` : ""}`);
    } else if (cur.lpfHash !== data.lpfHash) {
      writes.push((b) => b.update(ref, { ...data, updatedAt: FieldValue.serverTimestamp() }));
      report.updated++;
      report.lines.push(`~ ${data.date} ${data.chantierName}${cur.date !== data.date ? ` (avant : ${cur.date})` : ""}`);
      if (cur.date !== data.date) {
        notify(cur.teamNames, { date: cur.date, type: "suppression", chantier: cur.chantierName });
        notify(cur.teamNames, { date: data.date, type: "ajout", chantier: data.chantierName });
      }
    }
  }
  for (const [id, cur] of current) {
    if (wanted.has(id) || cur.date < today) continue; // l'historique de la pointeuse n'est jamais effacé
    writes.push((b) => b.delete(pt.collection("planning").doc(id)));
    report.deleted++;
    report.lines.push(`− ${cur.date} ${cur.chantierName}`);
    notify(cur.teamNames, { date: cur.date, type: "suppression", chantier: cur.chantierName });
  }
  for (const [uid, list] of changes) {
    writes.push((b) => b.update(pt.collection("users").doc(uid), { pendingChanges: FieldValue.arrayUnion(...list) }));
    report.notified += list.length;
  }

  if (!dryRun) {
    for (let i = 0; i < writes.length; i += 400) {
      const batch = pt.batch();
      writes.slice(i, i + 400).forEach((w) => w(batch));
      await batch.commit();
    }
  }
  return report;
}

/** Jours en arrière où un passage confirmé peut encore être validé par les pointages */
const VALIDATION_DAYS = 3; // court : chaque envoi relit ces pointages (quota gratuit Firebase : 50 000 lectures par jour)

/**
 * Fin de pointage → passage effectué chez Les Petites Fées.
 * Un passage confirmé passe en « Effectué » quand des pointages terminés existent le même jour sur son chantier
 * (dans la Pointeuse LPF, la Pointeuse ou les deux) et qu'il n'y en a plus aucun en cours.
 * La durée pointée (pauses déduites, toutes pointeuses confondues) est notée sur le passage.
 */
export async function validateFromPointages(lpf: Firestore, sources: ValidationSource[], dryRun = false): Promise<string[]> {
  if (!sources.length) return [];
  const today = todayISO();
  const since = addDays(today, -VALIDATION_DAYS);
  const [mSnap, ...pSnaps] = await Promise.all([
    lpf.collection("missions").where("date", ">=", since).where("date", "<=", today).get(),
    ...sources.map((src) => src.pt.collection("pointages").where("timestamp", ">=", new Date(`${since}T00:00:00`).toISOString()).get()),
  ]);
  // Pointages manuels compris ; la « Saisie rapide » (Régularisation) est ignorée : sa date est fictive (début de période)
  const pointages = pSnaps.map((pSnap) => pSnap.docs.map((d) => d.data())
    .filter((p) => p.userName !== "Régularisation" && !String(p.notes ?? "").startsWith("(Saisie Rapide"))
    .map((p) => ({
      chantierId: String(p.chantierId ?? ""), chantier: norm(String(p.chantier ?? "")),
      date: toISODate(new Date(p.timestamp)), start: new Date(p.timestamp).getTime(),
      end: p.endTime ? new Date(p.endTime).getTime() : null, pauseMs: Number(p.pauseDurationMs) || 0,
    })));
  const t = new Date().toISOString();
  const done: string[] = [];
  const batch = lpf.batch();
  for (const d of mSnap.docs) {
    const m = { id: d.id, ...d.data() } as Mission;
    if (m.status !== "CONFIRMED") continue;
    const sameDay = sources.flatMap((src, i) => {
      const g = src.gites.get(m.giteId);
      if (!g) return [];
      const cid = src.chantierFor.get(g.id)?.id ?? g[src.target.giteField];
      const c = src.chantiers.find((x) => x.id === cid);
      if (!c) return [];
      const names = new Set([c.name, ...c.aliases].map(norm));
      return pointages[i].filter((p) => p.date === m.date && (p.chantierId === c.id || names.has(p.chantier)));
    });
    if (!sameDay.length || sameDay.some((p) => p.end === null)) continue; // personne n'a pointé, ou pointage encore en cours
    const workedMin = Math.round(sameDay.reduce((s, p) => s + Math.max(0, p.end! - p.start - p.pauseMs), 0) / 60000);
    const doneAt = new Date(Math.max(...sameDay.map((p) => p.end!))).toISOString();
    batch.update(d.ref, { status: "DONE", doneAt, doneBy: "Pointeuse", workedMin, updatedAt: t, notifyAdmin: false, notifyDone: true });
    done.push(`✓ ${m.date} ${missionTitle(m)} (${Math.floor(workedMin / 60)} h ${String(workedMin % 60).padStart(2, "0")} pointées)`);
  }
  if (!dryRun && done.length) {
    await batch.commit();
    await lpf.collection("activity").add({ at: t, by: "Pointeuse", message: `${done.length} passage(s) marqué(s) effectué(s) d'après les pointages` });
  }
  return done;
}
