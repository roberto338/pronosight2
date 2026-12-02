// ══════════════════════════════════════════════
// scripts/ecart-valeurs.js — pourquoi les values réelles ne font pas l'historique ?
// ══════════════════════════════════════════════
//
//   node scripts/ecart-valeurs.js
//
// LECTURE SEULE. Sur 35 753 matchs (prono/failles.js), la value de marché
// bat la clôture de +4,5 % avec le plafond 2,60. Nos values réelles :
// −0,8 %. Ce script cherche d'où vient l'écart.
//
//  A. La même stratégie, rejouée sur football-data.co.uk pendant NOTRE
//     période réelle (depuis le 03/10) : si elle perd aussi, ce n'est pas
//     notre code, c'est la période.
//  B. Pour chaque value réelle retrouvée dans les fichiers, décomposition :
//       CLV = (cote × p_publication − 1)          ce qu'on croyait avoir
//           + cote × (p_clôture − p_publication)  ce que le juste prix a fait ensuite
//     et comparaison de NOTRE juste prix (consensus The Odds API) à celui
//     de football-data (moyenne d'avant-match, Betfair d'avant-match).
//  C. Découpages : nombre de bookmakers du consensus, marché, cote, bourse.

import { query } from '../db/database.js';
import pool from '../db/database.js';
import { fichierPour, chargerFichier, apparier, chargerHistorique } from '../prono/data/football-data-uk.js';
import { clvPari, bootstrapMoyenne } from '../prono/engine/clv.js';
import { probasJustes, cotesDe, parisValeurMarche, bilanParis, AVANT_MATCH } from '../prono/engine/marche.js';
import { mulberry32 } from '../prono/engine/montecarlo.js';
import { coteNette, commissionDe } from '../victor/commission.js';

const rnd = mulberry32(20261203);
const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '   —   ' : `${x >= 0 ? '+' : '−'}${(Math.abs(x) * 100).toFixed(d).padStart(d + 3)} %`);
const moy = (t) => { const v = t.filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const icm = (t) => { const i = bootstrapMoyenne(t.filter(Number.isFinite), { rnd }); return i ? `[${pct(i.basse)} ; ${pct(i.haute)}]` : ''; };
const ISSUE = { '1X2:HOME': ['x12', '1'], '1X2:DRAW': ['x12', 'X'], '1X2:AWAY': ['x12', '2'], 'OU:OVER:2.5': ['ou', 'over'], 'OU:UNDER:2.5': ['ou', 'under'] };
const BFE_AVANT = { h: 'BFEH', d: 'BFED', a: 'BFEA', over: 'BFE>2.5', under: 'BFE<2.5' };
const DEBUT_REEL = '2026-10-03';

const { rows } = await query(`
  SELECT id, to_char(date, 'YYYY-MM-DD') AS date, competition, sport_key, equipe_a, equipe_b,
         pari_code, cote, bookmaker, proba_juste, nb_bookmakers, gagne
  FROM ps_valeurs_marche ORDER BY date, id`);
// Juste prix du marché le plus précis à la publication (migration 017).
const sharp = new Map();
try {
  const { rows: sh } = await query(`SELECT valeur_id, proba_sharp, source, avantage_sharp FROM ps_valeurs_sharp`);
  for (const x of sh) sharp.set(x.valeur_id, x);
} catch (err) {
  console.log(`(juste prix « sharp » illisible : ${err.message})`);
}
await pool.end();

// ── A. La stratégie de l'historique, pendant notre période réelle ──
console.log('\n── A. La stratégie de l\'historique rejouée sur football-data, depuis le 03/10/2026 ──');
const divisions = 'E0,E1,E2,E3,SP1,SP2,D1,D2,I1,I2,F1,F2,N1,P1,B1,SC0,T1,G1'.split(',');
const { rencontres } = await chargerHistorique({ saisons: ['2627'], divisions });
const recentes = rencontres.filter(r => String(r.joue_le).slice(0, 10) >= DEBUT_REEL);
console.log(`${recentes.length} matchs joués depuis le ${DEBUT_REEL} dans ${divisions.length} divisions.`);
for (const coteMax of [10, 2.6]) {
  const b = bilanParis(parisValeurMarche(recentes, { seuilEdge: 0.02, methode: 'puissance', coteMax: coteMax - 1e-9 }), { rnd });
  console.log(`  plafond ${String(coteMax).padEnd(4)} ${String(b.n).padStart(5)} paris · rendement ${pct(b.roi)} · CLV ${pct(b.clv)} ${b.icClv ? `[${pct(b.icClv.basse)} ; ${pct(b.icClv.haute)}]` : ''}`);
}

// ── B. Nos values réelles, une par une ──
const mesures = [];
for (const v of rows) {
  const iss = ISSUE[v.pari_code];
  if (!iss) continue;
  const fichier = fichierPour(v.competition, v.date, v.sport_key);
  if (!fichier) continue;
  let r;
  try { r = apparier(v, await chargerFichier(fichier.url)); } catch { r = null; }
  if (!r) continue;
  const nette = coteNette(Number(v.cote), v.bookmaker);
  const clo = clvPari(nette, r.ligne, v.pari_code);
  if (clo.erreur) continue;
  const pPub = Number(v.proba_juste);
  const pFdAvg = probasJustes(r.ligne, AVANT_MATCH.moyenne, 'puissance')[iss[0]]?.[iss[1]] ?? null;
  const pBfe = probasJustes(r.ligne, BFE_AVANT, 'puissance')[iss[0]]?.[iss[1]] ?? null;
  const k = iss[1] === '1' ? '1' : iss[1] === 'X' ? 'X' : iss[1] === '2' ? '2' : iss[1];
  const maxAvant = cotesDe(r.ligne, AVANT_MATCH.meilleure)[k];
  mesures.push({
    v, nette, pPub, pClo: clo.probaJuste, pFdAvg, pBfe, maxAvant,
    crue: nette * pPub - 1,
    clv: clo.valeur,
    derive: nette * (clo.probaJuste - pPub),
    // La règle de l'historique aurait-elle pris ce pari avec les cotes de football-data ?
    reprise: pFdAvg && maxAvant ? maxAvant * pFdAvg - 1 > 0.02 : null,
    marche: iss[0] === 'x12' ? '1X2' : 'OU2.5',
    bourse: commissionDe(v.bookmaker) > 0,
  });
}

console.log(`\n── B. Nos values réelles retrouvées dans les fichiers : ${mesures.length} / ${rows.length} ──`);
console.log(`  Avantage qu'on croyait avoir (cote nette × notre juste prix − 1)  ${pct(moy(mesures.map(m => m.crue)))}`);
console.log(`  Ce que le juste prix a fait jusqu'à la clôture (cote × Δp)        ${pct(moy(mesures.map(m => m.derive)))} ${icm(mesures.map(m => m.derive))}`);
console.log(`  = CLV réel                                                         ${pct(moy(mesures.map(m => m.clv)))} ${icm(mesures.map(m => m.clv))}`);
console.log('\n  Notre juste prix comparé aux autres (points de probabilité, + = on surestime l\'issue jouée) :');
const ecart = (a, b) => mesures.filter(m => Number.isFinite(m[a]) && Number.isFinite(m[b])).map(m => m[a] - m[b]);
for (const [nom, a, b] of [
  ['notre consensus − moyenne football-data (avant-match)', 'pPub', 'pFdAvg'],
  ['notre consensus − Betfair Exchange (avant-match)', 'pPub', 'pBfe'],
  ['notre consensus − clôture (Pinnacle/Betfair)', 'pPub', 'pClo'],
  ['moyenne football-data (avant-match) − clôture', 'pFdAvg', 'pClo'],
]) {
  const e = ecart(a, b);
  console.log(`  ${nom.padEnd(56)} ${String(e.length).padStart(3)} · ${pct(moy(e), 2)} ${icm(e)}`);
}
const rep = mesures.filter(m => m.reprise !== null);
console.log(`\n  La règle de l'historique, avec les cotes de football-data, aurait pris ${rep.filter(m => m.reprise).length} de ces ${rep.length} values.`);
console.log(`    CLV de celles qu'elle aurait prises : ${pct(moy(rep.filter(m => m.reprise).map(m => m.clv)))} · des autres : ${pct(moy(rep.filter(m => !m.reprise).map(m => m.clv)))}`);
const avecMax = mesures.filter(m => m.maxAvant);
console.log(`  Notre meilleure cote nette comparée à la meilleure cote football-data (avant-match) : ${pct(moy(avecMax.map(m => m.nette / m.maxAvant - 1)), 2)}`);

// ── C. Découpages ──
console.log('\n── C. CLV réel par groupe ──');
const groupe = (nom, f) => {
  const g = new Map();
  for (const m of mesures) { const k = f(m); if (!g.has(k)) g.set(k, []); g.get(k).push(m); }
  for (const [k, l] of [...g.entries()].sort()) {
    console.log(`  ${`${nom} : ${k}`.padEnd(40)} ${String(l.length).padStart(3)} · cru ${pct(moy(l.map(m => m.crue)))} · dérive ${pct(moy(l.map(m => m.derive)))} · CLV ${pct(moy(l.map(m => m.clv)))}`);
  }
};
groupe('bookmakers au consensus', m => { const n = Number(m.v.nb_bookmakers) || 0; return n < 10 ? '5 à 9' : n < 15 ? '10 à 14' : '15 et plus'; });
groupe('marché', m => m.marche);
groupe('cote', m => (m.nette < 2.6 ? '< 2,60' : '≥ 2,60'));
groupe('bourse de paris', m => (m.bourse ? 'oui (écartées depuis le 29/10)' : 'non'));
groupe('mois', m => m.v.date.slice(0, 7));

// ── D. Confirmation par le marché le plus précis (mesure parallèle, 017) ──
console.log('\n── D. La value était-elle confirmée par Pinnacle ou une bourse à la publication ? ──');
const avecSharp = mesures.filter(m => sharp.has(m.v.id) && sharp.get(m.v.id).avantage_sharp != null);
if (!avecSharp.length) console.log('  pas encore de value mesurée avec son juste prix « sharp »');
for (const [nom, f] of [['confirmée (cote > juste prix sharp)', m => Number(sharp.get(m.v.id).avantage_sharp) > 0],
  ['contredite (cote ≤ juste prix sharp)', m => Number(sharp.get(m.v.id).avantage_sharp) <= 0]]) {
  const l = avecSharp.filter(f);
  if (!l.length) continue;
  const notees = l.filter(m => m.v.gagne === true || m.v.gagne === false);
  const roi = notees.length ? notees.reduce((a, m) => a + (m.v.gagne ? m.nette - 1 : -1), 0) / notees.length : null;
  console.log(`  ${nom.padEnd(38)} ${String(l.length).padStart(3)} · CLV ${pct(moy(l.map(m => m.clv)))} ${icm(l.map(m => m.clv))} · rendement ${pct(roi)} (${notees.length} notées)`);
}
// Toutes les values enregistrées avec leur juste prix sharp, mesurables ou non dans les fichiers.
const toutes = rows.filter(v => sharp.has(v.id) && sharp.get(v.id).avantage_sharp != null && (v.gagne === true || v.gagne === false));
for (const [nom, f] of [['toutes notées, confirmées', v => Number(sharp.get(v.id).avantage_sharp) > 0],
  ['toutes notées, contredites', v => Number(sharp.get(v.id).avantage_sharp) <= 0]]) {
  const l = toutes.filter(f);
  if (!l.length) continue;
  const roi = l.reduce((a, v) => a + (v.gagne ? coteNette(Number(v.cote), v.bookmaker) - 1 : -1), 0) / l.length;
  console.log(`  ${nom.padEnd(38)} ${String(l.length).padStart(3)} · rendement ${pct(roi)}`);
}

console.log(`
Lecture :
  • A négatif → la période est mauvaise pour la stratégie, pas notre code.
  • « dérive » très négative → notre juste prix surestime l'issue jouée : notre
    consensus n'est pas assez précis (trop peu de bookmakers, ou relevé trop tôt).
  • « notre consensus − moyenne football-data » positif → notre moyenne est
    biaisée par rapport au marché large ; la corriger rapprocherait de l'historique.`);
