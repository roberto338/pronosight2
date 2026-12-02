// ══════════════════════════════════════════════
// scripts/audit-notation-valeurs.js — les values sont-elles bien notées ?
// ══════════════════════════════════════════════
//
//   node scripts/audit-notation-valeurs.js
//
// LECTURE SEULE. Rejoué le 02/12 : les values à cote nette ≥ 2,60 ont fait
// 0 gagnée sur 20 sur la période de test, pour ~5 attendues. Le hasard seul
// le produit rarement : soit la notation (ESPN) se trompe, soit le juste
// prix surestime les outsiders.
//
// Ce script compare chaque value notée au résultat d'une source
// INDÉPENDANTE d'ESPN : les fichiers football-data.co.uk (FTHG / FTAG), et
// au prix juste de CLÔTURE qu'ils contiennent (Betfair, sinon Pinnacle).
// Il dit donc à la fois si la notation est juste, et combien de gagnantes
// le marché de clôture attendait.

import { fichierPour, chargerFichier, apparier } from '../prono/data/football-data-uk.js';
import { clvPari } from '../prono/engine/clv.js';
import { evaluerCode } from '../victor/paris.js';
import { coteNette } from '../victor/commission.js';
import { query } from '../db/database.js';
import pool from '../db/database.js';

const SEUIL = 2.60;
const { rows } = await query(`
  SELECT id, to_char(date, 'YYYY-MM-DD') AS date, competition, sport_key, equipe_a, equipe_b,
         pari_code, cote, bookmaker, proba_juste, gagne, score_reel
  FROM ps_valeurs_marche WHERE gagne IS NOT NULL ORDER BY date, id`);
await pool.end();

let concordants = 0, discordants = 0, introuvables = 0;
const lignes = [];
const groupes = { 'cote < 2,60': [], 'cote ≥ 2,60': [] };
for (const v of rows) {
  const nette = coteNette(Number(v.cote), v.bookmaker);
  const groupe = nette >= SEUIL ? 'cote ≥ 2,60' : 'cote < 2,60';
  const fichier = fichierPour(v.competition, v.date, v.sport_key);
  let r = null;
  if (fichier) {
    try { r = apparier(v, await chargerFichier(fichier.url)); } catch { r = null; }
  }
  const hg = r?.ligne?.FTHG ?? r?.ligne?.HG, ag = r?.ligne?.FTAG ?? r?.ligne?.AG;
  const verdictFichier = r && hg !== undefined && hg !== '' ? evaluerCode(v.pari_code, Number(hg), Number(ag)) : null;
  const cloture = r ? clvPari(nette, r.ligne, v.pari_code) : null;
  const probaCloture = cloture && !cloture.erreur ? cloture.probaJuste : null;
  let statut;
  if (verdictFichier === null) { statut = 'introuvable'; introuvables++; }
  else if (verdictFichier === v.gagne) { statut = 'ok'; concordants++; }
  else { statut = 'DISCORDANT'; discordants++; }
  groupes[groupe].push({ v, nette, probaCloture, verdictFichier });
  if (groupe === 'cote ≥ 2,60' || statut === 'DISCORDANT') {
    lignes.push(`${v.date} #${v.id} ${v.equipe_a} vs ${v.equipe_b} (${v.competition}) · ${v.pari_code} @ ${nette.toFixed(2)} ${v.bookmaker}`
      + ` · base : ${v.gagne ? 'GAGNÉE' : 'perdue'} ${v.score_reel || ''}`
      + ` · fichier : ${verdictFichier === null ? '—' : `${verdictFichier ? 'GAGNÉE' : 'perdue'} ${hg}-${ag}`}`
      + `${probaCloture ? ` · proba clôture ${Math.round(probaCloture * 100)} %` : ''} · juste à la publication ${Math.round(Number(v.proba_juste) * 100)} %`
      + `${statut === 'DISCORDANT' ? '  ← DISCORDANT' : ''}`);
  }
}

console.log('\n── Notation des values de marché, contrôlée par football-data.co.uk ──\n');
for (const l of lignes) console.log(l);
console.log(`\nToutes les values notées : ${rows.length} · concordantes ${concordants} · DISCORDANTES ${discordants} · non vérifiables ${introuvables}`);

console.log('\n── Gagnantes observées et attendues ──');
for (const [nom, g] of Object.entries(groupes)) {
  const gagnees = g.filter(x => x.v.gagne).length;
  const attPub = g.reduce((a, x) => a + Number(x.v.proba_juste), 0);
  const avecClo = g.filter(x => x.probaCloture);
  const attClo = avecClo.reduce((a, x) => a + x.probaCloture, 0);
  const gagClo = avecClo.filter(x => x.v.gagne).length;
  // Probabilité d'observer si peu de gagnantes (ou moins), sous le juste prix de publication.
  let dist = [1];
  for (const x of g) {
    const p = Number(x.v.proba_juste), suiv = new Array(dist.length + 1).fill(0);
    dist.forEach((q, k) => { suiv[k] += q * (1 - p); suiv[k + 1] += q * p; });
    dist = suiv;
  }
  const pBas = dist.slice(0, gagnees + 1).reduce((a, b) => a + b, 0);
  console.log(`${nom.padEnd(12)} ${String(g.length).padStart(3)} values · ${gagnees} gagnées`
    + ` · attendues ${attPub.toFixed(1)} selon le juste prix de publication (P(≤ ${gagnees}) = ${(pBas * 100).toFixed(1)} %)`
    + ` · sur ${avecClo.length} retrouvées : ${gagClo} gagnées pour ${attClo.toFixed(1)} attendues à la clôture`);
}
