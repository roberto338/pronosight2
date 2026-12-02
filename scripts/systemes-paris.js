// ══════════════════════════════════════════════
// scripts/systemes-paris.js — quel système aurait le plus rapporté, et tient-il ?
// ══════════════════════════════════════════════
//
//   node scripts/systemes-paris.js
//
// LECTURE SEULE. Rejoue tous les paris notés depuis le lancement :
//   A. les pronos de Victor (cote de marché, hors double chance) ;
//   B. les values de marché (cote nette de commission).
// Pour chacun : filtres, règles de mise, apprentissage sans regard vers le
// futur. Chaque système est CHOISI sur les 60 % les plus anciens et JUGÉ
// sur les 40 % suivants. Voir victor/systemes.js.

import { query } from '../db/database.js';
import pool from '../db/database.js';
import { familleProno } from '../victor/valeur-suivi.js';
import { coteNette, commissionDe } from '../victor/commission.js';
import { bilanFixe, rejouer, MISES, apprentissage, decouper, choisirPuisJuger } from '../victor/systemes.js';

const pct = (x) => (x == null || Number.isNaN(x) ? '   —   ' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1).padStart(5)} %`);
const u = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)} u`;
const ligne = (nom, b) => `│ ${nom.padEnd(38).slice(0, 38)} ${String(b.n).padStart(4)}  ${b.n ? `${Math.round(b.gagnes / b.n * 100)} %`.padStart(5) : '   — '}`
  + `  ${b.attendu != null ? `${Math.round(b.attendu * 100)} %`.padStart(5) : '   — '}  ${pct(b.roi)}  [${pct(b.ic95[0])} ; ${pct(b.ic95[1])}]  ${u(b.profit).padStart(8)}  creux ${u(b.plusBas)}`;
const entete = (titre) => {
  console.log(`\n┌─ ${titre}`);
  console.log('│ système                                paris  gagnés  cotes  rendement   intervalle à 95 %           profit   pire creux');
};
const tranche = (c) => (c < 1.45 ? '1 · < 1,45' : c < 1.70 ? '2 · 1,45–1,69' : c < 2.00 ? '3 · 1,70–1,99' : c < 2.60 ? '4 · 2,00–2,59' : '5 · ≥ 2,60');

function filtresCommuns(paris) {
  const f = [{ nom: 'Tout jouer', garde: () => true }];
  for (const fam of [...new Set(paris.map(p => p.famille))]) f.push({ nom: `Seulement : ${fam}`, garde: p => p.famille === fam });
  for (const t of [...new Set(paris.map(p => tranche(p.cote)))].sort()) f.push({ nom: `Cote ${t}`, garde: p => tranche(p.cote) === t });
  f.push({ nom: 'Cote < 2,00', garde: p => p.cote < 2 });
  f.push({ nom: 'Cote 1,45 à 2,09', garde: p => p.cote >= 1.45 && p.cote < 2.10 });
  return f;
}

function sectionFiltres(titre, paris, filtres) {
  const r = choisirPuisJuger(paris, filtres);
  console.log(`\n══ ${titre} — choix sur ${r.nChoix} paris, test sur ${r.nTest} (à partir du ${r.coupe || '?'}) ══`);
  entete('Sur la période de CHOIX (ce qu\'on aurait vu)');
  for (const x of r.notes.filter(x => x.avant.n)) console.log(ligne(x.nom, x.avant));
  console.log('└');
  entete('Les mêmes filtres sur la période de TEST (jamais vue au moment du choix)');
  for (const x of r.notes.filter(x => x.apres.n)) console.log(ligne(x.nom, x.apres));
  console.log('└');
  if (r.meilleur) {
    console.log(`→ Meilleur filtre au choix : « ${r.meilleur.nom} » (${pct(r.meilleur.avant.roi)} sur ${r.meilleur.avant.n} paris)`);
    console.log(`  Sur la période de test : ${pct(r.meilleur.apres.roi)} sur ${r.meilleur.apres.n} paris`
      + ` — « Tout jouer » y fait ${pct(r.notes[0].apres.roi)} sur ${r.notes[0].apres.n}.`);
  }
}

function sectionApprentissage(titre, paris, cles) {
  const { test } = decouper(paris);
  entete(`${titre} — apprentissage : jouer un segment seulement s'il gagnait AVANT (≥ 15 paris)`);
  console.log(ligne('Tout jouer (référence)', bilanFixe(paris)));
  for (const [nom, cle] of cles) console.log(ligne(nom, bilanFixe(apprentissage(paris, cle))));
  console.log('│ — sur la seule période de test —');
  console.log(ligne('Tout jouer (référence)', bilanFixe(test)));
  const debutTest = test[0]?.date;
  for (const [nom, cle] of cles) console.log(ligne(nom, bilanFixe(apprentissage(paris, cle).filter(p => p.date >= debutTest))));
  console.log('└');
}

function sectionMises(titre, paris, regles) {
  console.log(`\n┌─ ${titre} — règles de mise, bankroll de départ 100 u, dans l'ordre chronologique`);
  console.log('│ règle                     misé total     profit   rendement   bankroll finale   plus bas   plus grosse mise');
  for (const [nom, regle] of regles) {
    const r = rejouer(paris, regle);
    console.log(`│ ${nom.padEnd(24)} ${r.mises.toFixed(0).padStart(10)} u ${u(r.profit).padStart(10)}   ${pct(r.roi)}   ${r.bankrollFinale.toFixed(1).padStart(12)} u   ${r.plusBasBankroll.toFixed(1).padStart(7)} u   ${r.plusGrosseMise.toFixed(1).padStart(7)} u${r.ruine ? '  RUINÉ' : ''}`);
  }
  console.log('└');
}

// ══ A. Pronos de Victor ══
const { rows: pv } = await query(`
  SELECT to_char(date, 'YYYY-MM-DD') AS date, pronostic_correct AS gagne, cote_estimee AS cote, pari_code,
         confiance, competition, EXTRACT(HOUR FROM created_at AT TIME ZONE 'Europe/Paris')::int AS heure
  FROM ps_pronostics
  WHERE pronostic_correct IS NOT NULL AND cote_confirmee = true
    AND cote_estimee IS NOT NULL AND pari_code NOT LIKE 'DC:%'
  ORDER BY date, id`);
const victor = pv.map(p => ({
  ...p, cote: Number(p.cote),
  famille: familleProno(p.pari_code) === 'Victoire'
    ? (String(p.pari_code).startsWith('1X2:HOME') ? 'Victoire domicile' : 'Victoire extérieur')
    : familleProno(p.pari_code),
  job: p.heure < 11 ? 'matin' : 'après-midi',
}));
console.log(`\n── Systèmes de paris rejoués sur l'historique ──`);
console.log(`A. Pronos de Victor : ${victor.length} paris notés, du ${victor[0]?.date} au ${victor.at(-1)?.date}`);

const fV = filtresCommuns(victor);
fV.push({ nom: 'Sans « moins de buts »', garde: p => p.famille !== 'Moins de buts' });
fV.push({ nom: 'Confiance « Très élevée »', garde: p => /tr[eè]s/i.test(p.confiance || '') });
fV.push({ nom: 'Confiance « Élevée »', garde: p => /^[ée]lev/i.test(p.confiance || '') });
fV.push({ nom: 'Job du matin (7h)', garde: p => p.job === 'matin' });
fV.push({ nom: 'Job de l\'après-midi (13h)', garde: p => p.job === 'après-midi' });
fV.push({ nom: 'Domicile, cote < 2,00', garde: p => p.famille === 'Victoire domicile' && p.cote < 2 });
sectionFiltres('A. Victor — filtres', victor, fV);
sectionApprentissage('A. Victor', victor, [
  ['par type de pari', p => p.famille],
  ['par tranche de cote', p => tranche(p.cote)],
  ['par type × tranche de cote', p => `${p.famille}|${tranche(p.cote)}`],
  ['par compétition', p => p.competition || '?'],
]);
sectionMises('A. Victor', victor, [
  ['mise fixe (1 u)', MISES.fixe],
  ['gain constant (1 u)', MISES.gainConstant],
  ['martingale (×2, max 64)', MISES.martingale],
]);

// ══ A bis. Victor par marge sur le juste prix (enregistrée depuis la migration 016) ══
// C'est ce tableau qui dira quel écart minimum exiger avant de publier.
try {
  const { rows: pm } = await query(`
    SELECT to_char(p.date, 'YYYY-MM-DD') AS date, p.pronostic_correct AS gagne, p.cote_estimee AS cote, m.valeur
    FROM ps_pronostics p JOIN ps_pronostics_marche m ON m.prono_id = p.id
    WHERE p.pronostic_correct IS NOT NULL AND p.cote_confirmee = true AND m.valeur IS NOT NULL
    ORDER BY p.date, p.id`);
  const avecMarge = pm.map(r => ({ ...r, cote: Number(r.cote), valeur: Number(r.valeur) }));
  entete(`A bis. Victor par marge sur le juste prix — ${avecMarge.length} paris notés depuis la migration 016`);
  if (!avecMarge.length) console.log('│ pas encore de pari noté avec sa marge enregistrée');
  for (const [nom, garde] of [
    ['Marge < 2 %', r => r.valeur < 0.02], ['Marge 2 à 4 %', r => r.valeur >= 0.02 && r.valeur < 0.04],
    ['Marge ≥ 4 %', r => r.valeur >= 0.04], ['Tous', () => true],
  ]) { const b = bilanFixe(avecMarge.filter(garde)); if (b.n) console.log(ligne(nom, b)); }
  console.log('└');
} catch (err) {
  console.log(`\nMarge sur le juste prix : illisible (${err.message})`);
}

// ══ B. Values de marché ══
const { rows: vm } = await query(`
  SELECT to_char(date, 'YYYY-MM-DD') AS date, gagne, cote, bookmaker, proba_juste, pari_code, competition
  FROM ps_valeurs_marche WHERE gagne IS NOT NULL ORDER BY date, id`);
const valeurs = vm.map(v => {
  const nette = coteNette(Number(v.cote), v.bookmaker);
  return {
    ...v, coteAffichee: Number(v.cote), cote: nette, proba_juste: Number(v.proba_juste),
    avantage: Number(v.proba_juste) * nette - 1,
    bourse: commissionDe(v.bookmaker) > 0,
    famille: familleProno(v.pari_code),
  };
});
console.log(`\nB. Values de marché : ${valeurs.length} notées, du ${valeurs[0]?.date} au ${valeurs.at(-1)?.date} (cote nette de commission)`);
const fB = filtresCommuns(valeurs);
for (const s of [0.02, 0.04, 0.06, 0.08]) fB.push({ nom: `Avantage net ≥ ${s * 100} %`, garde: p => p.avantage >= s });
fB.push({ nom: 'Hors bourses de paris', garde: p => !p.bourse });
fB.push({ nom: 'Hors bourses, cote < 3', garde: p => !p.bourse && p.cote < 3 });
fB.push({ nom: 'Hors bourses, avantage ≥ 3 %', garde: p => !p.bourse && p.avantage >= 0.03 });
fB.push({ nom: 'Cote < 3', garde: p => p.cote < 3 });
sectionFiltres('B. Values — filtres', valeurs, fB);
sectionApprentissage('B. Values', valeurs, [
  ['par bookmaker', p => p.bookmaker || '?'],
  ['par tranche de cote', p => tranche(p.cote)],
]);
sectionMises('B. Values', valeurs, [
  ['mise fixe (1 u)', MISES.fixe],
  ['gain constant (1 u)', MISES.gainConstant],
  ['Kelly au quart (≤ 3 %)', MISES.kellyQuart],
  ['martingale (×2, max 64)', MISES.martingale],
]);

console.log(`
Lecture : un système ne compte que s'il gagne sur la période de TEST, et si
son intervalle à 95 % y reste au-dessus de zéro. Une martingale ne change
pas le rendement attendu ; elle échange de petits gains fréquents contre
des pertes rares et énormes.`);
await pool.end();
