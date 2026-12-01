/**
 * Envoi immédiat du planning vers la Pointeuse LPF et la Pointeuse (sinon : automatiquement une fois par jour).
 * Usage : npm run sync:pointeuse -- --dry-run   (affiche ce qui serait envoyé, sans rien écrire)
 *         npm run sync:pointeuse                (FIREBASE_SERVICE_ACCOUNT + POINTEUSE_SERVICE_ACCOUNT et/ou POINTEUSE_LDPR_SERVICE_ACCOUNT)
 */
process.env.TZ ||= "Europe/Brussels";

import { initAdmin } from "./lib/admin";
import { POINTEUSES, POINTEUSE_WEEKS, initPointeuse, syncPointeuse, validateFromPointages, type ValidationSource } from "./lib/pointeuse";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const { db } = initAdmin();
  const sources: ValidationSource[] = [];
  let failed = false;
  for (const target of POINTEUSES) {
    console.log(`\n===== ${target.label} (${target.project}) =====`);
    try {
      const pt = initPointeuse(target);
      if (!pt) { console.log(`${target.env} manquant : ${target.label} ignorée.`); continue; }
      const r = await syncPointeuse(db, pt, dryRun, target);
      sources.push(r.source);
      r.lines.sort().forEach((l) => console.log(l));
      if (r.newChantiers.length) console.log(`\nChantiers ${dryRun ? "à créer" : "créés"} dans la pointeuse (aucun chantier du même nom) : ${r.newChantiers.join(", ")}`);
      if (r.fichesControle.length) console.log(`\nFiches de contrôle ${dryRun ? "à régler" : "réglées"} d'après le type du lieu :\n  ${r.fichesControle.join("\n  ")}`);
      if (r.fiches.length) console.log(`\nFiches chantier ${dryRun ? "à compléter" : "complétées"} :\n  ${r.fiches.join("\n  ")}`);
      console.log(`\n${dryRun ? "Simulation (rien n'a été écrit)" : "✓ Planning envoyé"} — ${POINTEUSE_WEEKS} semaines : ${r.created} ajouté(s), ${r.updated} modifié(s), ${r.deleted} retiré(s), ${r.notified} notification(s) d'équipe`);
      if (!dryRun) await db.doc("settings/main").set({ [target.runField]: new Date().toISOString(), [target.errorField]: null }, { merge: true });
    } catch (e) {
      failed = true;
      console.error(`${target.label} :`, e);
      if (!dryRun) await db.doc("settings/main").set({ [target.errorField]: (e instanceof Error ? e.message : String(e)).slice(0, 300) }, { merge: true });
    }
  }
  if (!sources.length) throw new Error("Aucune pointeuse configurée (POINTEUSE_SERVICE_ACCOUNT, POINTEUSE_LDPR_SERVICE_ACCOUNT)");
  const validated = await validateFromPointages(db, sources, dryRun);
  if (validated.length) console.log(`\nPassages ${dryRun ? "à marquer" : "marqués"} effectués d'après les pointages :\n  ${validated.join("\n  ")}`);
  if (failed) process.exitCode = 1;
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((e) => { console.error(e); process.exit(1); });
