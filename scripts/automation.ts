/**
 * Les Petites Fées — automatisations (exécutées toutes les 30 min par GitHub Actions)
 *  1. File d'e-mails (relances manuelles, invitations)
 *  2. Nouvelles demandes / annulations → e-mail aux gestionnaires
 *  3. Confirmations, refus, déplacements → e-mail aux clients (regroupés)
 *  5. Synchronisation iCal Airbnb / Booking (toutes les heures, ou sur demande)
 *  6. Relances de fin de mois (jours configurés dans les paramètres)
 *  7. Passages réguliers : création des prochaines dates (toujours 4 mois à l'avance)
 *  8. Envoi du planning vers les pointeuses (Pointeuse LPF et Pointeuse, une fois par jour, si leur clé est configurée)
 *
 * Usage local : FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run automation
 */
process.env.TZ ||= "Europe/Brussels";

import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { initAdmin } from "./lib/admin";
import { APP_URL, send, sendSms, type Attachment } from "./lib/mailer";
import { adminRequestsEmail, adminSignupEmail, doneSummaryEmail, inviteEmail, ownerUpdateEmail, reminderEmail } from "./lib/emails";
import { MAX_ICS_BYTES, isReservation, parseIcs, safeFeedUrl } from "./lib/ical";
import { extendAll } from "./lib/recurrences";
import { configuredPointeuses, initPointeuse, syncPointeuse, type PointeuseTarget } from "./lib/pointeuse";
import { FICHES_COLLECTION, estValidee, ficheId, nomFichierPdf, remplirPdf, type FicheControle } from "./lib/fiches-controle";
import { DEFAULT_SETTINGS, type Gite, type Mission, type Profile, type Settings } from "../src/lib/types";
import { addDays, currentPeriod, formatDate, periodBounds, periodLabel, shiftPeriod, toISODate, todayISO } from "../src/lib/format";

/** Heure (Bruxelles) à partir de laquelle l'envoi quotidien vers la Pointeuse LPF est fait */
const POINTEUSE_HOUR = 19;

const { db } = initAdmin();
const now = () => new Date().toISOString();

async function loadSettings(): Promise<Settings> {
  const snap = await db.doc("settings/main").get();
  return { ...DEFAULT_SETTINGS, ...(snap.data() ?? {}) } as Settings;
}

async function profiles() {
  const snap = await db.collection("profiles").get();
  return new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() } as Profile]));
}

const giteMap = async () => {
  const snap = await db.collection("gites").get();
  return new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() } as Gite]));
};

/* ---------------- 1. File d'e-mails ---------------- */
async function mailQueue(s: Settings, people: Map<string, Profile>) {
  const snap = await db.collection("mail").where("status", "==", "PENDING").get();
  for (const d of snap.docs) {
    const m = d.data();
    const p = people.get(m.to);
    if (m.kind === "REMINDER" && p) {
      await reminderFor(p, shiftPeriod(currentPeriod(), 1), s, d.id);
    } else if (m.kind === "INVITE" && p) {
      const [subject, email] = inviteEmail(p, s);
      await send(db, p.email, subject, email, s, "INVITE", d.id);
    } else {
      await send(db, m.to, m.subject, { title: m.subject, intro: m.text, cta: { label: "Accéder au site", url: `${APP_URL}/connexion/` } }, s, m.kind ?? "OTHER", d.id);
    }
  }
  return snap.size;
}

/* ---------------- 2. Notifications gestionnaires ---------------- */
async function notifyAdmins(s: Settings, people: Map<string, Profile>) {
  const snap = await db.collection("missions").where("notifyAdmin", "==", true).get();
  if (snap.empty) return 0;
  const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Mission).sort((a, b) => a.date.localeCompare(b.date));
  const created = items.filter((m) => m.status === "REQUESTED");
  const cancelled = items.filter((m) => m.status === "CANCELLED");
  const gites = await giteMap();
  for (const a of [...people.values()].filter((p) => p.role === "ADMIN" && p.active && p.notifyEmail)) {
    const [subject, email] = adminRequestsEmail(a, created, cancelled, gites, people);
    await send(db, a.email, subject, email, s, "NEW_REQUEST");
  }
  const batch = db.batch();
  snap.docs.forEach((d) => batch.update(d.ref, { notifyAdmin: false }));
  await batch.commit();
  return snap.size;
}

/* ---------------- 2b. Inscriptions et nouveaux lieux ---------------- */
async function newSignups(s: Settings, people: Map<string, Profile>) {
  const [profs, gites] = await Promise.all([
    db.collection("profiles").where("notifyAdmin", "==", true).get(),
    db.collection("gites").where("notifyAdmin", "==", true).get(),
  ]);
  if (profs.empty && gites.empty) return 0;
  const clients = profs.docs.map((d) => ({ id: d.id, ...d.data() }) as Profile);
  const places = gites.docs.map((d) => ({ id: d.id, ...d.data() }) as Gite);
  for (const a of [...people.values()].filter((p) => p.role === "ADMIN" && p.active && p.notifyEmail)) {
    const [subject, email] = adminSignupEmail(a, clients, places);
    await send(db, a.email, subject, email, s, "NEW_REQUEST");
  }
  const batch = db.batch();
  [...profs.docs, ...gites.docs].forEach((d) => batch.update(d.ref, { notifyAdmin: false }));
  await batch.commit();
  return profs.size + gites.size;
}

/* ---------------- 3. Notifications clients ---------------- */
async function notifyOwners(s: Settings, people: Map<string, Profile>) {
  const snap = await db.collection("missions").where("notifyOwner", "in", ["CONFIRMED", "REFUSED", "MOVED", "CANCELLED"]).get();
  if (snap.empty) return 0;
  const groups = new Map<string, Mission[]>();
  for (const d of snap.docs) {
    const m = { id: d.id, ...d.data() } as Mission;
    groups.set(m.ownerEmail, [...(groups.get(m.ownerEmail) ?? []), m]);
  }
  const gites = await giteMap();
  for (const [email, list] of groups) {
    const p = people.get(email);
    if (!p || !p.active || !p.notifyEmail) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    const [subject, mail, kind] = ownerUpdateEmail(p, list, gites, s);
    await send(db, p.email, subject, mail, s, kind);
  }
  const batch = db.batch();
  snap.docs.forEach((d) => batch.update(d.ref, { notifyOwner: null }));
  await batch.commit();
  return snap.size;
}

/* ---------------- 4. Résumé du soir : nettoyages effectués (+ fiches de contrôle) ---------------- */
/** Bases des pointeuses pour lire les fiches de contrôle (clé absente ou abîmée : ignorée, mail sans fiche) */
type PointeuseDb = { target: PointeuseTarget; pt: Firestore };
function pointeusesJoignables(): PointeuseDb[] {
  const out: PointeuseDb[] = [];
  for (const target of configuredPointeuses()) {
    try { const pt = initPointeuse(target); if (pt) out.push({ target, pt }); } catch (e) { console.error(`Fiches de contrôle : ${target.label} injoignable :`, e); }
  }
  return out;
}

/** Fiche de contrôle validée du passage (remplie dans une des pointeuses), ou null */
async function ficheDuPassage(pts: PointeuseDb[], m: Mission, g?: Gite): Promise<{ fiche: FicheControle; pt: Firestore } | null> {
  if (!g) return null;
  for (const { target, pt } of pts) {
    const chantierId = g[target.link];
    if (!chantierId) continue;
    try {
      const snap = await pt.collection(FICHES_COLLECTION).doc(ficheId(chantierId, m.date)).get();
      const f = snap.exists ? { id: snap.id, ...snap.data() } : null;
      if (estValidee(f)) return { fiche: f, pt };
    } catch (e) {
      console.error(`Fiche de contrôle de ${m.date} ${g.name} (${target.label}) :`, e);
    }
  }
  return null;
}

async function notifyDone(s: Settings, people: Map<string, Profile>) {
  // Une fois par jour, après l'envoi à la pointeuse (19 h) : un passage marqué effectué par erreur peut encore être rouvert
  if (new Date().getHours() < POINTEUSE_HOUR || s.lastDoneSummaryRun?.slice(0, 10) === todayISO()) return null;
  const snap = await db.collection("missions").where("notifyDone", "==", true).get();
  await db.doc("settings/main").set({ lastDoneSummaryRun: todayISO() }, { merge: true });
  if (snap.empty) return 0;
  const gites = await giteMap();
  const pts = pointeusesJoignables();
  // Gîtes : toujours annoncés. Autres lieux (bureaux, appartements…) : seulement avec une fiche de contrôle validée.
  const groups = new Map<string, { m: Mission; fiche: FicheControle | null; pt: Firestore | null }[]>();
  for (const d of snap.docs) {
    const m = { id: d.id, ...d.data() } as Mission;
    const g = gites.get(m.giteId);
    if (m.status !== "DONE" || !g) continue;
    const found = await ficheDuPassage(pts, m, g);
    if (g.kind !== "GITE" && !found) continue;
    groups.set(m.ownerEmail, [...(groups.get(m.ownerEmail) ?? []), { m, fiche: found?.fiche ?? null, pt: found?.pt ?? null }]);
  }
  let sent = 0;
  for (const [email, items] of groups) {
    const p = people.get(email);
    if (!p || !p.active || !p.notifyEmail) continue;
    items.sort((a, b) => a.m.date.localeCompare(b.m.date));
    const attachments: Attachment[] = [];
    const jointes: { fiche: FicheControle; pt: Firestore }[] = [];
    for (const { fiche, pt } of items) {
      if (!fiche || !pt) continue;
      try {
        attachments.push({ filename: nomFichierPdf(fiche), content: Buffer.from(await remplirPdf(fiche)), contentType: "application/pdf" });
        jointes.push({ fiche, pt });
      } catch (e) {
        console.error(`PDF de la fiche ${fiche.id} :`, e);
      }
    }
    const [subject, mail, kind] = doneSummaryEmail(p, items.map((i) => i.m), gites, attachments.length);
    const status = await send(db, p.email, subject, mail, s, kind, undefined, attachments);
    sent++;
    // La pointeuse affiche « Envoyée au client » sur la fiche
    if (status === "SENT") {
      for (const { fiche: f, pt } of jointes) {
        await pt.collection(FICHES_COLLECTION).doc(f.id!).update({ envoyeeLe: now(), envoyeeA: p.email })
          .catch((e) => console.error(`Fiche ${f.id} : envoi non noté :`, e));
      }
    }
  }
  const batch = db.batch();
  snap.docs.forEach((d) => batch.update(d.ref, { notifyDone: false }));
  await batch.commit();
  return sent;
}

/* ---------------- 5. Synchronisation iCal ---------------- */
async function syncGite(g: Gite, s: Settings) {
  const today = todayISO();
  const horizon = addDays(today, 365);
  const seen = new Set<string>();
  const errors: string[] = [];
  let created = 0, moved = 0, cancelled = 0;

  for (const feed of g.icalFeeds ?? []) {
    try {
      const url = safeFeedUrl(feed.url);
      if (!url) throw new Error("lien refusé (adresse https:// d'Airbnb, Booking… attendue)");
      const res = await fetch(url, { headers: { "User-Agent": "LesPetitesFees/1.0" }, redirect: "follow", signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (res.url && !safeFeedUrl(res.url)) throw new Error("redirection vers une adresse refusée");
      if (Number(res.headers.get("content-length") || 0) > MAX_ICS_BYTES) throw new Error("calendrier trop volumineux");
      const text = await res.text();
      if (text.length > MAX_ICS_BYTES) throw new Error("calendrier trop volumineux");
      if (!text.includes("BEGIN:VCALENDAR")) throw new Error("ce lien n'est pas un calendrier iCal");
      for (const ev of parseIcs(text).filter(isReservation)) {
        const date = ev.end; // jour du départ = jour du nettoyage
        if (date < today || date > horizon) continue;
        const uid = `${feed.label}:${ev.uid}`.slice(0, 300);
        seen.add(uid);
        const existing = await db.collection("missions").where("giteId", "==", g.id).where("icalUid", "==", uid).limit(1).get();
        if (!existing.empty) {
          const doc = existing.docs[0];
          const m = doc.data() as Mission;
          if (m.date !== date && m.status !== "DONE") {
            await doc.ref.update({ date, notifyOwner: m.status === "CONFIRMED" ? "MOVED" : null, adminNote: `Déplacé par ${feed.label} (avant : ${formatDate(m.date, "short")})`, updatedAt: now() });
            moved++;
          }
          continue;
        }
        const sameDay = await db.collection("missions").where("giteId", "==", g.id).where("date", "==", date).get();
        if (sameDay.docs.some((d) => !["CANCELLED", "REFUSED"].includes(d.data().status))) continue;
        await db.collection("missions").add({
          giteId: g.id, giteName: g.name, giteColor: g.color, ownerEmail: g.ownerEmail, ownerName: g.ownerName,
          date, time: g.defaultTime || null, status: s.icalAutoConfirm ? "CONFIRMED" : "REQUESTED", source: "ICAL",
          icalUid: uid, icalSource: feed.label, urgent: ev.start === date, extraLinen: false,
          ownerNote: `Départ des voyageurs (${feed.label})`, adminNote: null, price: g.price,
          notifyAdmin: !s.icalAutoConfirm, notifyOwner: null, createdAt: now(), updatedAt: now(),
        });
        created++;
      }
    } catch (e) {
      errors.push(`${feed.label} : ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Réservations disparues → passage annulé (seulement si tous les flux ont répondu)
  if (!errors.length && g.icalFeeds?.length) {
    const future = await db.collection("missions").where("giteId", "==", g.id).where("source", "==", "ICAL").get();
    for (const d of future.docs) {
      const m = d.data() as Mission;
      if (m.date >= today && (m.status === "CONFIRMED" || m.status === "REQUESTED") && m.icalUid && !seen.has(m.icalUid)) {
        await d.ref.update({ status: "CANCELLED", adminNote: "Réservation annulée sur la plateforme", updatedAt: now() });
        cancelled++;
      }
    }
  }
  await db.collection("gites").doc(g.id).update({ icalLastSync: now(), icalLastError: errors.length ? errors.join(" · ").slice(0, 400) : null });
  if (created || moved || cancelled) {
    await db.collection("activity").add({ at: now(), by: "Synchro iCal", message: `${g.name} : ${created} ajouté(s), ${moved} déplacé(s), ${cancelled} annulé(s)` });
  }
  return { created, moved, cancelled, errors: errors.length };
}

async function icalSync(s: Settings, force: boolean) {
  const lastRun = (await db.doc("settings/main").get()).data()?.lastIcalRun as string | undefined;
  if (!force && lastRun && Date.now() - new Date(lastRun).getTime() < 55 * 60_000) return null;
  const snap = await db.collection("gites").where("active", "==", true).get();
  const total = { created: 0, moved: 0, cancelled: 0, errors: 0 };
  for (const d of snap.docs) {
    const g = { id: d.id, ...d.data() } as Gite;
    if (!g.icalFeeds?.length) continue;
    const r = await syncGite(g, s);
    total.created += r.created; total.moved += r.moved; total.cancelled += r.cancelled; total.errors += r.errors;
  }
  await db.doc("settings/main").set({ lastIcalRun: now(), syncRequestedAt: null }, { merge: true });
  return total;
}

/* ---------------- 6. Relances de fin de mois ---------------- */
async function reminderFor(p: Profile, period: string, s: Settings, logId?: string) {
  const { from, to } = periodBounds(period);
  const [gites, subs, missions] = await Promise.all([
    db.collection("gites").where("ownerEmail", "==", p.id).where("active", "==", true).get(),
    db.collection("submissions").where("ownerEmail", "==", p.id).where("period", "==", period).get(),
    db.collection("missions").where("ownerEmail", "==", p.id).where("date", ">=", from).where("date", "<=", to).get(),
  ]);
  const done = new Set([...subs.docs.map((d) => d.data().giteId), ...missions.docs.filter((d) => !["CANCELLED", "REFUSED"].includes(d.data().status)).map((d) => d.data().giteId)]);
  const missing = gites.docs.filter((d) => !done.has(d.id)).map((d) => d.data().name as string);
  if (!missing.length) {
    if (logId) await db.collection("mail").doc(logId).update({ status: "SENT", subject: "Relance inutile : planning déjà transmis", sentAt: now() });
    return false;
  }
  const [subject, email, url] = reminderEmail(p, period, missing, s);
  await send(db, p.email, subject, email, s, "REMINDER", logId);
  if (p.notifySms && p.phone) await sendSms(p.phone, `${s.companyName} : vos dates de nettoyage pour ${periodLabel(period)} ? Encodez-les en 30 s : ${url}`);
  return true;
}

async function monthlyReminders(s: Settings, people: Map<string, Profile>) {
  if (!s.reminderEnabled) return null;
  const today = todayISO();
  const day = Number(today.slice(8));
  if (new Date().getHours() < 9) return null; // pas d'e-mail en pleine nuit
  const results: Record<string, number> = {};
  // Échéances atteintes et pas encore traitées ce mois-ci. S'il y en a plusieurs (les automatisations
  // n'ont pas tourné entre le 20 et le 25, par exemple), une seule relance part : la plus récente.
  const due = ([[1, s.reminderDay1], [2, s.reminderDay2]] as const).filter(([n, d]) => d && day >= d && (s.lastReminderRun ?? "") < `${today.slice(0, 7)}#${n}`);
  for (const [n] of due.slice(-1)) {
    const key = `${today.slice(0, 7)}#${n}`;
    await db.doc("settings/main").set({ lastReminderRun: key }, { merge: true });
    s.lastReminderRun = key;
    let sent = 0;
    for (const p of people.values()) {
      if (p.role !== "OWNER" || !p.active) continue;
      if (await reminderFor(p, shiftPeriod(currentPeriod(), 1), s)) sent++;
    }
    results[`relance${n}`] = sent;
    if (sent) await db.collection("activity").add({ at: now(), by: "Automatique", message: `${sent} relance(s) envoyée(s) pour ${periodLabel(shiftPeriod(currentPeriod(), 1))}` });
  }
  return results;
}

/* ---------------- 8. Pointeuses (Pointeuse LPF et Pointeuse) ---------------- */
async function pointeuse(force: boolean) {
  const targets = configuredPointeuses();
  if (!targets.length) return null;
  const last = (await db.doc("settings/main").get()).data()?.lastPointeuseRun as string | undefined;
  // Une fois par jour, au premier passage après 19 h (les pointages de la journée sont finis), sauf envoi forcé
  const doneToday = !!last && toISODate(new Date(last)) === todayISO();
  if (!force && (doneToday || new Date().getHours() < POINTEUSE_HOUR)) return null;
  const results: Record<string, object> = {};
  const errors: string[] = [];
  // Chaque pointeuse dans son propre try : une clé abîmée ne bloque ni l'autre pointeuse, ni les e-mails, ni l'iCal
  for (const target of targets) {
    try {
      const pt = initPointeuse(target);
      if (!pt) continue;
      const r = await syncPointeuse(db, pt, false, target);
      if (r.created || r.updated || r.deleted || r.newChantiers.length || r.fiches.length) {
        await db.collection("activity").add({ at: now(), by: target.label, message: `Planning envoyé : ${r.created} ajouté(s), ${r.updated} modifié(s), ${r.deleted} retiré(s)${r.newChantiers.length ? ` · nouveaux chantiers : ${r.newChantiers.join(", ")}` : ""}${r.fiches.length ? ` · ${r.fiches.length} fiche(s) chantier complétée(s)` : ""}` });
      }
      results[target.key] = { ajoutes: r.created, modifies: r.updated, retires: r.deleted, chantiers: r.newChantiers.length, effectues: r.validated.length };
    } catch (e) {
      errors.push(`${target.label} : ${e instanceof Error ? e.message : String(e)}`);
      console.error(`${target.label} :`, e);
      results[target.key] = { erreur: true };
    }
  }
  await db.doc("settings/main").set({ lastPointeuseRun: now(), pointeuseError: errors.length ? errors.join(" · ").slice(0, 300) : null }, { merge: true });
  return results;
}

/* ---------------- 9. Durées de conservation (RGPD) ---------------- */
async function purge() {
  const limit = new Date(Date.now() - 365 * 86400000).toISOString();
  let n = 0;
  for (const [name, field] of [["mail", "createdAt"], ["activity", "at"]] as const) {
    const old = await db.collection(name).where(field, "<", limit).limit(400).get();
    if (old.empty) continue;
    const batch = db.batch();
    old.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    n += old.size;
  }
  return n;
}

/* ---------------- Exécution ---------------- */
async function main() {
  const started = Date.now();
  const s = await loadSettings();
  const people = await profiles();
  const force = !!s.syncRequestedAt || process.argv.includes("--sync");
  const report = {
    file: await mailQueue(s, people),
    ical: await icalSync(s, force),
    reguliers: await extendAll(db),
    pointeuse: await pointeuse(force),
    admins: await notifyAdmins(s, people),
    inscriptions: await newSignups(s, people),
    clients: await notifyOwners(s, people),
    effectues: await notifyDone(s, people),
    relances: await monthlyReminders(s, people),
    purge: await purge(),
  };
  await db.doc("settings/main").set({ lastAutomationRun: now(), automationRuns: FieldValue.increment(1) }, { merge: true });
  console.log(`✓ Automatisations terminées en ${((Date.now() - started) / 1000).toFixed(1)} s`, JSON.stringify(report));
}

main().catch((e) => {
  console.error("✗ Échec des automatisations :", e);
  process.exit(1);
});

export type { Firestore };
