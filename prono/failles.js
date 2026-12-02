// ══════════════════════════════════════════════
// prono/failles.js — biais favori-outsider et surebets, sur 6 saisons
// ══════════════════════════════════════════════
//
//   node prono/failles.js
//   node prono/failles.js --saisons=2425,2526 --divisions=E0,E1
//
// AUCUNE BASE, aucun crédit The Odds API : fichiers publics de
// football-data.co.uk (cotes d'avant-match et de clôture de chaque match).
//
// Question du 02/12 : quelles failles du marché PronoSight peut-il exploiter ?
//
//  1. Le biais favori-outsider : les bookmakers surpaient les outsiders et
//     sous-paient les favoris. Nos values à 2,60 et plus ont fait 6 gagnées
//     sur 49 pour ~12 attendues. Trois façons de retirer la marge sont
//     comparées : proportionnelle, puissance (celle de Victor), Shin (faite
//     pour ce biais). La meilleure est celle dont les probabilités collent
//     le mieux aux résultats (log-loss, et calibration par tranche de cote).
//  2. La value de marché de Victor rejouée avec chaque méthode, et avec le
//     plafond de cote 2,60 posé le 02/12 : tient-il sur 6 saisons ?
//  3. Les surebets : la meilleure cote de chaque issue, tous bookmakers
//     confondus, couvre-t-elle toutes les issues pour moins de 100 % ?

import { probasJustes, clotureJuste, parisValeurMarche, bilanParis, cotesDe, AVANT_MATCH } from './engine/marche.js';
import { mulberry32 } from './engine/montecarlo.js';
import { chargerHistorique } from './data/football-data-uk.js';

const arg = (nom, defaut) => (process.argv.slice(2).find(a => a.startsWith(`--${nom}=`)) || '').split('=')[1] || defaut;
const saisons = arg('saisons', '2122,2223,2324,2425,2526,2627').split(',');
const divisions = arg('divisions', 'E0,E1,E2,E3,SP1,SP2,D1,D2,I1,I2,F1,F2,N1,P1,B1,SC0,T1,G1').split(',');
const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '   —   ' : `${x >= 0 ? '+' : '−'}${(Math.abs(x) * 100).toFixed(d).padStart(d + 3)} %`);
const ic = (i) => (i ? `[${pct(i.basse)} ; ${pct(i.haute)}]` : '');
const rnd = mulberry32(20261202);
const METHODES = ['proportionnelle', 'puissance', 'shin'];

console.log('\n── Failles du marché : biais favori-outsider et surebets ──');
const { rencontres, rapport } = await chargerHistorique({ saisons, divisions });
const manquants = rapport.filter(r => r.erreur).length;
console.log(`${rencontres.length} matchs joués · saisons ${saisons.join(', ')} · ${divisions.length} divisions (${manquants} fichier(s) absent(s))\n`);

const issueDe = (m) => { const d = Number(m.buts_dom), e = Number(m.buts_ext); return d > e ? '1' : d < e ? '2' : 'X'; };

// ── 1. Quelle méthode décrit le mieux la réalité ? ──
console.log('── 1. Probabilités sans marge : laquelle colle aux résultats ? (log-loss, plus bas = mieux) ──');
for (const [nom, cols] of [['avant-match, moyenne des bookmakers', AVANT_MATCH.moyenne]]) {
  const totaux = Object.fromEntries(METHODES.map(m => [m, 0]));
  let n = 0;
  for (const r of rencontres) {
    const l = r.extra?.ligne; if (!l) continue;
    const ps = METHODES.map(m => probasJustes(l, cols, m).x12);
    if (ps.some(p => !p)) continue;
    const iss = issueDe(r);
    METHODES.forEach((m, i) => { totaux[m] -= Math.log(ps[i][iss]); });
    n++;
  }
  console.log(`  ${nom} (${n} matchs) : ${METHODES.map(m => `${m} ${(totaux[m] / n).toFixed(5)}`).join(' · ')}`);
}
{
  const totaux = Object.fromEntries(METHODES.map(m => [m, 0]));
  let n = 0;
  for (const r of rencontres) {
    const l = r.extra?.ligne; if (!l) continue;
    const ps = METHODES.map(m => clotureJuste(l, m).x12);
    if (ps.some(p => !p)) continue;
    const iss = issueDe(r);
    METHODES.forEach((m, i) => { totaux[m] -= Math.log(ps[i][iss]); });
    n++;
  }
  console.log(`  clôture (Pinnacle, sinon Betfair, sinon moyenne) (${n} matchs) : ${METHODES.map(m => `${m} ${(totaux[m] / n).toFixed(5)}`).join(' · ')}`);
}

// Calibration par tranche de cote : prévu (selon chaque méthode) contre réalisé.
console.log('\n  Calibration 1X2, cotes moyennes d\'avant-match — chaque issue de chaque match :');
console.log('  tranche de cote        issues   gagnées   prévu : proportionnelle · puissance · shin');
const TR = [[1, 1.5], [1.5, 2], [2, 2.6], [2.6, 4], [4, 7], [7, 1000]];
const cal = TR.map(() => ({ n: 0, g: 0, prop: 0, puiss: 0, shin: 0 }));
for (const r of rencontres) {
  const l = r.extra?.ligne; if (!l) continue;
  const c = cotesDe(l, AVANT_MATCH.moyenne);
  const ps = METHODES.map(m => probasJustes(l, AVANT_MATCH.moyenne, m).x12);
  if (ps.some(p => !p)) continue;
  const iss = issueDe(r);
  for (const k of ['1', 'X', '2']) {
    const t = TR.findIndex(([a, b]) => c[k] >= a && c[k] < b);
    if (t < 0) continue;
    const x = cal[t];
    x.n++; if (iss === k) x.g++;
    x.prop += ps[0][k]; x.puiss += ps[1][k]; x.shin += ps[2][k];
  }
}
TR.forEach(([a, b], i) => {
  const x = cal[i]; if (!x.n) return;
  const r = (v) => `${(v / x.n * 100).toFixed(1)} %`;
  console.log(`  ${`${a.toFixed(2)} – ${b > 100 ? '…' : b.toFixed(2)}`.padEnd(20)} ${String(x.n).padStart(7)}   ${r(x.g).padStart(7)}   ${r(x.prop).padStart(7)} · ${r(x.puiss).padStart(7)} · ${r(x.shin).padStart(7)}`);
});

// ── 2. La value de marché de Victor avec chaque méthode, et le plafond 2,60 ──
console.log('\n── 2. Value de marché (meilleure cote > juste prix du consensus), seuil 2 % ──');
console.log('  méthode            plafond   paris     rendement [IC 95 %]              CLV face à la clôture [IC 95 %]');
for (const methode of ['puissance', 'shin']) {
  for (const coteMax of [10, 2.6]) {
    const paris = parisValeurMarche(rencontres, { seuilEdge: 0.02, methode, coteMax: coteMax - 1e-9 });
    const b = bilanParis(paris, { rnd });
    console.log(`  ${methode.padEnd(18)} ${String(coteMax).padStart(5)}  ${String(b.n).padStart(6)}   ${pct(b.roi)} ${ic(b.icRoi).padEnd(22)}   ${pct(b.clv)} ${ic(b.icClv)}`);
  }
}
{
  const paris = parisValeurMarche(rencontres, { seuilEdge: 0.02, methode: 'puissance' });
  console.log('\n  Méthode de la puissance, par tranche de cote (vérifie le plafond 2,60) :');
  for (const [a, b] of [[1, 1.6], [1.6, 2.1], [2.1, 2.6], [2.6, 4], [4, 10.01]]) {
    const dans = paris.filter(p => p.cote >= a && p.cote < b);
    const bl = bilanParis(dans, { rnd });
    console.log(`  cote ${`${a.toFixed(2)}–${b.toFixed(2)}`.padEnd(11)} ${String(bl.n).padStart(6)} paris · rendement ${pct(bl.roi)} ${ic(bl.icRoi).padEnd(22)} · CLV ${pct(bl.clv)}`);
  }
}

// ── 3. Surebets ──
// La meilleure cote de chaque issue, tous bookmakers suivis par
// football-data (colonnes Max*). Σ 1/meilleure cote < 1 : couvrir toutes
// les issues rapporte quel que soit le résultat. Limite : ces maxima ne
// sont pas forcément simultanés, et viennent parfois de bookmakers exotiques.
console.log('\n── 3. Surebets : Σ 1/meilleure cote < 100 % ──');
for (const [nom, cols] of [
  ['avant-match', { h: 'MaxH', d: 'MaxD', a: 'MaxA', over: 'Max>2.5', under: 'Max<2.5' }],
  ['clôture', { h: 'MaxCH', d: 'MaxCD', a: 'MaxCA', over: 'MaxC>2.5', under: 'MaxC<2.5' }],
]) {
  for (const marche of ['1X2', 'OU2.5']) {
    let n = 0, arbs = 0, somme = 0;
    const tailles = [];
    for (const r of rencontres) {
      const c = cotesDe(r.extra?.ligne || {}, cols);
      const cot = marche === '1X2' ? [c['1'], c['X'], c['2']] : [c.over, c.under];
      if (cot.some(x => !x)) continue;
      n++;
      const s = cot.reduce((a, x) => a + 1 / x, 0);
      if (s < 1) { arbs++; somme += 1 / s - 1; tailles.push(1 / s - 1); }
    }
    tailles.sort((a, b) => b - a);
    console.log(`  ${nom.padEnd(12)} ${marche.padEnd(6)} ${String(n).padStart(6)} matchs · surebets ${String(arbs).padStart(5)} (${n ? (arbs / n * 100).toFixed(1) : '—'} %)`
      + ` · gain moyen ${arbs ? pct(somme / arbs, 2) : '—'} · médian ${tailles.length ? pct(tailles[Math.floor(tailles.length / 2)], 2) : '—'}`);
  }
}
console.log('\nRappel : mesures sur le passé. Un surebet réel dure souvent quelques minutes,');
console.log('et les bookmakers limitent vite les comptes qui les jouent.');
