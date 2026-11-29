/**
 * Envoi immédiat du planning vers les pointeuses (Pointeuse LPF et Pointeuse ; sinon : automatiquement chaque soir).
 * Usage : npm run sync:pointeuse -- --dry-run   (affiche ce qui serait envoyé, sans rien écrire)
 *         npm run sync:pointeuse                (FIREBASE_SERVICE_ACCOUNT + POINTEUSE_SERVICE_ACCOUNT et/ou POINTEUSE_LDPR_SERVICE_ACCOUNT)
 */
process.env.TZ ||= "Europe/Brussels";

import { initAdmin } from "./lib/admin";
import { POINTEUSE_WEEKS, configuredPointeuses, initPointeuse, syncPointeuse } from "./lib/pointeuse";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const targets = configuredPointeuses();
  if (!targets.length) throw new Error("Aucune clé de pointeuse : POINTEUSE_SERVICE_ACCOUNT (projet pointeuse-lpf) et/ou POINTEUSE_LDPR_SERVICE_ACCOUNT (projet pointeuse-ldpr)");
  const { db } = initAdmin();
  for (const target of targets) {
    const pt = initPointeuse(target)!;
    console.log(`\n===== ${target.label} =====`);
    const r = await syncPointeuse(db, pt, dryRun, target);
    r.lines.sort().forEach((l) => console.log(l));
    if (r.newChantiers.length) console.log(`\nChantiers ${dryRun ? "à créer" : "créés"} dans la pointeuse (aucun chantier du même nom) : ${r.newChantiers.join(", ")}`);
    if (r.validated.length) console.log(`\nPassages ${dryRun ? "à marquer" : "marqués"} effectués d'après les pointages :\n  ${r.validated.join("\n  ")}`);
    if (r.fichesControle.length) console.log(`\nFiches de contrôle ${dryRun ? "à régler" : "réglées"} d'après le type du lieu :\n  ${r.fichesControle.join("\n  ")}`);
    if (r.fiches.length) console.log(`\nFiches chantier ${dryRun ? "à compléter" : "complétées"} :\n  ${r.fiches.join("\n  ")}`);
    console.log(`\n${dryRun ? "Simulation (rien n'a été écrit)" : "✓ Planning envoyé"} — ${POINTEUSE_WEEKS} semaines : ${r.created} ajouté(s), ${r.updated} modifié(s), ${r.deleted} retiré(s), ${r.notified} notification(s) d'équipe`);
  }
  if (!dryRun) await db.doc("settings/main").set({ lastPointeuseRun: new Date().toISOString(), pointeuseError: null }, { merge: true });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
