// ══════════════════════════════════════════════
// scripts/clv-par-heure.js — publier plus tôt rapporte-t-il plus ?
// ══════════════════════════════════════════════
//
//   node scripts/clv-par-heure.js
//
// LECTURE SEULE. Les premières cotes (la veille) sont réputées moins
// précises que celles du jour du match, et le CLV de Victor montre que le
// marché bouge en moyenne de +1,5 % dans son sens APRÈS publication. Plus
// on publie tôt, mieux on serait payé : à vérifier avant de déplacer le job
// de 7h à la veille au soir.
//
// Pour chaque prono de Victor (cote de marché) et chaque value de marché :
// heures entre la publication et le coup d'envoi, valeur à la cote publiée
// face au prix juste de clôture (football-data.co.uk), et mouvement du
// marché. Regroupé par tranche d'heures.

import { query } from '../db/database.js';
import pool from '../db/database.js';
import { clvPari, familleMarche, bootstrapMoyenne } from '../prono/engine/clv.js';
import { coteFiable } from '../prono/engine/audit.js';
import { mulberry32 } from '../prono/engine/montecarlo.js';
import { fichierPour, chargerFichier, apparier } from '../prono/data/football-data-uk.js';
import { coteNette } from '../victor/commission.js';

const rnd = mulberry32(20261202);
const pct = (x) => (x == null || !Number.isFinite(x) ? '   —   ' : `${x >= 0 ? '+' : '−'}${(Math.abs(x) * 100).toFixed(1).padStart(4)} %`);
const TRANCHES = [[0, 3, 'moins de 3 h'], [3, 6, '3 à 6 h'], [6, 12, '6 à 12 h'], [12, 24, '12 à 24 h'], [24, 1e9, '24 h et plus']];

const { rows: victor } = await query(`
  SELECT id, to_char(date, 'YYYY-MM-DD') AS date, heure, competition, equipe_a, equipe_b, match,
         pari_code, cote_estimee, cote_confirmee, confiance_score,
         EXTRACT(EPOCH FROM (((date + heure::time) AT TIME ZONE 'Europe/Paris') - (created_at AT TIME ZONE 'UTC'))) / 3600 AS heures
  FROM ps_pronostics
  WHERE cote_confirmee = true AND pari_code IS NOT NULL AND cote_estimee IS NOT NULL
    AND heure ~ '^[0-2][0-9]:[0-5][0-9]$'
  ORDER BY date, id`);
const { rows: valeurs } = await query(`
  SELECT id, to_char(date, 'YYYY-MM-DD') AS date, competition, sport_key, equipe_a, equipe_b,
         pari_code, cote, bookmaker,
         EXTRACT(EPOCH FROM (debut_utc - created_at)) / 3600 AS heures
  FROM ps_valeurs_marche WHERE debut_utc IS NOT NULL ORDER BY date, id`);
await pool.end();

async function mesurer(liste, cote, sportKey = () => null) {
  const sortie = [];
  for (const p of liste) {
    if (!familleMarche(p.pari_code)) continue;
    const fichier = fichierPour(p.competition, p.date, sportKey(p));
    if (!fichier) continue;
    let r;
    try { r = apparier(p, await chargerFichier(fichier.url)); } catch { r = null; }
    if (!r) continue;
    const c = clvPari(cote(p), r.ligne, p.pari_code);
    if (c.erreur) continue;
    sortie.push({ ...c, heures: Number(p.heures) });
  }
  return sortie;
}

function tableau(titre, mesures) {
  console.log(`\n── ${titre} : ${mesures.length} pari(s) mesurés face à la clôture ──`);
  console.log('  publié avant le match    paris   valeur à la cote publiée [IC 95 %]        mouvement du marché ensuite');
  for (const [a, b, nom] of [...TRANCHES, [-1e9, 1e9, 'tous']]) {
    const dans = mesures.filter(m => m.heures >= a && m.heures < b);
    if (!dans.length) continue;
    const v = dans.map(m => m.valeur), mv = dans.map(m => m.mouvement).filter(Number.isFinite);
    const moy = (t) => (t.length ? t.reduce((x, y) => x + y, 0) / t.length : null);
    const i = bootstrapMoyenne(v, { rnd });
    console.log(`  ${nom.padEnd(22)} ${String(dans.length).padStart(6)}   ${pct(moy(v))} ${i ? `[${pct(i.basse)} ; ${pct(i.haute)}]` : ''.padEnd(22)}   ${pct(moy(mv))}`);
  }
  const negatifs = mesures.filter(m => m.heures < 0).length;
  if (negatifs) console.log(`  (${negatifs} publié(s) après le coup d'envoi annoncé : heure du match probablement fausse)`);
}

console.log('\n── Publier plus tôt rapporte-t-il plus ? ──');
const mv = await mesurer(victor.filter(coteFiable), p => Number(p.cote_estimee));
tableau('Victor', mv);
const mvv = await mesurer(valeurs, p => coteNette(Number(p.cote), p.bookmaker), p => p.sport_key);
tableau('Values de marché', mvv);
console.log('\nLecture : si la valeur et le mouvement sont nettement meilleurs pour les paris');
console.log('publiés tôt, avancer la publication (veille au soir) capte de meilleures cotes.');
