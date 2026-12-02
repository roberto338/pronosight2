// ══════════════════════════════════════════════
// prono/test-unit.js — contrôle du moteur statistique
// ══════════════════════════════════════════════
//
// Aucune base, aucun réseau, aucune clé API. C'est la raison d'être de
// l'isolement de prono/engine/ : un modèle qu'on ne peut pas vérifier sans
// appeler une API tierce n'est jamais vérifié.
//
// Les valeurs attendues des trois premiers tests sont calculées à la main,
// pas relevées sur une exécution : un test qui recopie la sortie du code
// qu'il contrôle ne contrôle rien.

import { poidsAnciennete, calculerForces, calculerLambdas } from './engine/ratings.js';
import { poissonPmf, matriceScores } from './engine/poisson.js';
import { marchesDepuisMatrice } from './engine/markets.js';
import { simuler, mulberry32, quantile } from './engine/montecarlo.js';
import { devigoriser, edge, kelly, estValue, probasPuissance, probasShin } from './engine/odds.js';
import { scoreConfiance } from './engine/confidence.js';
import { analyserMatch } from './engine/index.js';
import {
  ligneDepuisFixture, versHistorique, moyennesDepuisLignes,
  MOY_DOM_DEFAUT, MOY_EXT_DEFAUT,
  SOURCES_MEMORISEES,
} from './data/normalisation.js';
import {
  issueReelle, noterRencontre, resumer, paniersCalibration,
  ecartCalibration, etalonTauxDeBase, gainRelatif, comparerAuTauxDeBase, HASARD_1X2,
} from './engine/backtest.js';
import { rejouer } from './engine/rejeu.js';
import {
  gainPari, resumerParis, bootstrapRoi, verifierBandes, echelleOrdonnee, BANDES, coteFiable,
} from './engine/audit.js';

import {
  familleMarche, prixCloture, clvPari, resumerClv, N_MIN_VERDICT,
} from './engine/clv.js';
import {
  saisonDe, fichierPour, lireCsv, versRencontre, memeEquipe, apparier, versRencontreModele, paysDe,
} from './data/football-data-uk.js';
import { probasJustes, clotureJuste, comparerLogLoss, apportAuMarche, parisDuModele, parisValeurMarche, bilanParis, AVANT_MATCH } from './engine/marche.js';

let ok = 0, ko = 0;
const echecs = [];

function verifie(libelle, obtenu, attendu) {
  if (JSON.stringify(obtenu) === JSON.stringify(attendu)) ok++;
  else { ko++; echecs.push(`${libelle} — attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`); }
}
function presque(libelle, obtenu, attendu, tolerance = 1e-5) {
  if (Number.isFinite(obtenu) && Math.abs(obtenu - attendu) <= tolerance) ok++;
  else { ko++; echecs.push(`${libelle} — attendu ~${attendu} (±${tolerance}), obtenu ${obtenu}`); }
}
function vrai(libelle, condition, detail = '') {
  if (condition) ok++;
  else { ko++; echecs.push(`${libelle}${detail ? ' — ' + detail : ''}`); }
}

// ══════════════════════════════════════════════
// Poisson — valeurs calculées à la main
// ══════════════════════════════════════════════
// P(X=0 ; λ=1,5) = e^-1,5                = 0,2231302
// P(X=2 ; λ=1,5) = e^-1,5 × 1,5²/2       = 0,2231302 × 1,125 = 0,2510214
// P(X=3 ; λ=2,0) = e^-2 × 8/6            = 0,1353353 × 1,333… = 0,1804470
presque('Poisson P(0 ; 1,5)', poissonPmf(0, 1.5), 0.2231302);
presque('Poisson P(2 ; 1,5)', poissonPmf(2, 1.5), 0.2510214);
presque('Poisson P(3 ; 2,0)', poissonPmf(3, 2.0), 0.1804470);
verifie('Poisson refuse un k négatif',     poissonPmf(-1, 1.5), 0);
verifie('Poisson refuse un k non entier',  poissonPmf(1.5, 1.5), 0);

// La masse totale d'une loi de Poisson tronquée à 8 doit rester quasi complète.
let masse8 = 0;
for (let i = 0; i <= 8; i++) masse8 += poissonPmf(i, 1.5);
vrai('Troncature à 8 buts négligeable (λ=1,5)', masse8 > 0.9999, `masse = ${masse8}`);

// ══════════════════════════════════════════════
// Matrice de scores et correction de Dixon-Coles
// ══════════════════════════════════════════════
const M = matriceScores(1.5, 1.2);
let sommeM = 0;
for (const ligne of M) for (const p of ligne) sommeM += p;
presque('Matrice normalisée à 1', sommeM, 1, 1e-12);

const sansDC = matriceScores(1.5, 1.2, { rho: 0 });
vrai('Dixon-Coles rehausse le 0-0', M[0][0] > sansDC[0][0], `${M[0][0]} vs ${sansDC[0][0]}`);
vrai('Dixon-Coles rehausse le 1-1', M[1][1] > sansDC[1][1], `${M[1][1]} vs ${sansDC[1][1]}`);
vrai('Dixon-Coles abaisse le 1-0',  M[1][0] < sansDC[1][0], `${M[1][0]} vs ${sansDC[1][0]}`);
vrai('Dixon-Coles abaisse le 0-1',  M[0][1] < sansDC[0][1], `${M[0][1]} vs ${sansDC[0][1]}`);

// La conséquence qui compte : sans la correction, le nul est sous-estimé,
// et toute value détectée sur le X est un artefact du modèle.
const nulAvec  = marchesDepuisMatrice(M).parCle['1X2:X'];
const nulSans  = marchesDepuisMatrice(sansDC).parCle['1X2:X'];
vrai('Sans Dixon-Coles, le nul est sous-estimé', nulAvec > nulSans, `${nulAvec} vs ${nulSans}`);

// ══════════════════════════════════════════════
// Marchés — cohérence interne
// ══════════════════════════════════════════════
const { parCle, scoresProbables } = marchesDepuisMatrice(M);
presque('1 + X + 2 = 1', parCle['1X2:1'] + parCle['1X2:X'] + parCle['1X2:2'], 1, 1e-12);
presque('Over + Under = 1 (2,5)', parCle['OU_2.5:over'] + parCle['OU_2.5:under'], 1, 1e-12);
presque('BTTS oui + non = 1', parCle['BTTS:oui'] + parCle['BTTS:non'], 1, 1e-12);
vrai('Over 1,5 plus probable qu\'Over 3,5', parCle['OU_1.5:over'] > parCle['OU_3.5:over']);
vrai('Scores probables triés', scoresProbables[0].proba >= scoresProbables[1].proba);

// Symétrie : deux équipes identiques et aucun avantage du terrain → 1 et 2 égaux.
const sym = marchesDepuisMatrice(matriceScores(1.4, 1.4)).parCle;
presque('Sans avantage du terrain, P(1) = P(2)', sym['1X2:1'] - sym['1X2:2'], 0, 1e-12);
// Avec avantage du terrain, P(1) > P(2) — sinon le modèle ne modélise rien.
const avecTerrain = marchesDepuisMatrice(matriceScores(1.55, 1.20)).parCle;
vrai('Avec avantage du terrain, P(1) > P(2)', avecTerrain['1X2:1'] > avecTerrain['1X2:2']);

// ══════════════════════════════════════════════
// Pondération et rétrécissement
// ══════════════════════════════════════════════
presque('Poids d\'un match du jour', poidsAnciennete(0), 1);
presque('Poids à la demi-vie', poidsAnciennete(90), 0.5);
presque('Poids à deux demi-vies', poidsAnciennete(180), 0.25);

const REF = new Date('2026-09-16T00:00:00Z');
const ctx = { moyLigue: 1.4, aujourdhui: REF };

const sansDonnees = calculerForces([], ctx);
presque('Sans historique, attaque = 1', sansDonnees.attaque, 1);
presque('Sans historique, défense = 1', sansDonnees.defense, 1);
verifie('Sans historique, 0 match compté', sansDonnees.nMatchs, 0);

// Une équipe pile dans la moyenne doit ressortir à 1, quel que soit le shrinkage.
const moyenne = calculerForces(
  Array.from({ length: 10 }, (_, i) => ({
    date: new Date(REF.getTime() - (i + 1) * 864e5).toISOString().slice(0, 10),
    butsMarques: 1.4, butsEncaisses: 1.4,
  })), ctx);
presque('Équipe moyenne : attaque = 1', moyenne.attaque, 1, 1e-9);

// Le test qui protège des chiffres absurdes : un seul 5-0 ne fait pas une
// attaque à 3,6. Le rétrécissement doit ramener la force près de 1.
const unSeulCarton = calculerForces(
  [{ date: '2026-09-15', butsMarques: 5, butsEncaisses: 0 }], ctx);
vrai('Un seul 5-0 ne produit pas une attaque délirante',
  unSeulCarton.attaque < 1.6, `attaque = ${unSeulCarton.attaque}`);
vrai('Un seul 5-0 rehausse tout de même l\'attaque',
  unSeulCarton.attaque > 1.0, `attaque = ${unSeulCarton.attaque}`);

// Les matchs anciens pèsent moins : même score, 300 jours plus tôt.
const recent = calculerForces([{ date: '2026-09-15', butsMarques: 4, butsEncaisses: 0 }], ctx);
const vieux  = calculerForces([{ date: '2025-11-20', butsMarques: 4, butsEncaisses: 0 }], ctx);
vrai('Un vieux match pèse moins qu\'un récent', vieux.attaque < recent.attaque,
  `${vieux.attaque} vs ${recent.attaque}`);

// Données aberrantes ignorées sans faire tomber le calcul.
const sale = calculerForces([
  { date: '2026-09-15', butsMarques: 2, butsEncaisses: 1 },
  { date: '2026-09-10', butsMarques: null, butsEncaisses: 1 },
  { date: '2026-09-05', butsMarques: -3, butsEncaisses: 2 },
], ctx);
verifie('Lignes invalides écartées', sale.nMatchs, 1);

// ══════════════════════════════════════════════
// Buts attendus
// ══════════════════════════════════════════════
const neutre = { attaque: 1, defense: 1, nMatchs: 0, poidsTotal: 0 };
const L = { moyButsDom: 1.55, moyButsExt: 1.20, moyLigue: 1.375 };
const lam = calculerLambdas(neutre, neutre, L);
presque('Deux équipes moyennes : λ domicile = moyenne de ligue', lam.lambdaDom, 1.55);
presque('Deux équipes moyennes : λ extérieur = moyenne de ligue', lam.lambdaExt, 1.20);

const fort = { attaque: 1.5, defense: 0.7, nMatchs: 10, poidsTotal: 10 };
const duel = calculerLambdas(fort, neutre, L);
presque('Attaque forte contre défense moyenne', duel.lambdaDom, 1.55 * 1.5);
presque('Attaque moyenne contre défense forte', duel.lambdaExt, 1.20 * 0.7);

// ══════════════════════════════════════════════
// Cotes : marge, espérance, Kelly
// ══════════════════════════════════════════════
// Marché sans marge : 2,0 / 4,0 / 4,0 → 0,50 + 0,25 + 0,25 = 1,00 exactement.
const sansMarge = devigoriser({ '1X2:1': 2.0, '1X2:X': 4.0, '1X2:2': 4.0 });
presque('Marché équitable : marge nulle', sansMarge.overround['1X2'], 0, 1e-12);
presque('Marché équitable : P(1) = 0,50', sansMarge.probaMarche['1X2:1'], 0.5, 1e-12);

// Marché réel : 1,90 / 3,50 / 4,20
// 1/1,90 + 1/3,50 + 1/4,20 = 0,5263158 + 0,2857143 + 0,2380952 = 1,0501253
const reel = devigoriser({ '1X2:1': 1.90, '1X2:X': 3.50, '1X2:2': 4.20 });
presque('Marge du bookmaker détectée', reel.overround['1X2'], 0.0501253, 1e-6);
const sommeDevig = reel.probaMarche['1X2:1'] + reel.probaMarche['1X2:X'] + reel.probaMarche['1X2:2'];
presque('Après dévigorisation, somme = 1', sommeDevig, 1, 1e-12);
vrai('La dévigorisation abaisse la probabilité implicite brute',
  reel.probaMarche['1X2:1'] < 1 / 1.90, `${reel.probaMarche['1X2:1']} vs ${1 / 1.90}`);

// Un 1X2 incomplet ne permet pas de mesurer la marge : on refuse de deviner.
const partiel = devigoriser({ '1X2:1': 1.90 });
verifie('1X2 incomplet : pas de dévigorisation', partiel.probaMarche['1X2:1'], null);
verifie('1X2 incomplet : pas de marge annoncée', partiel.overround['1X2'], null);
// Un marché binaire à deux cotes, lui, est complet.
const binaire = devigoriser({ 'BTTS:oui': 1.80, 'BTTS:non': 1.95 });
vrai('Marché binaire dévigorisé', binaire.probaMarche['BTTS:oui'] > 0);

presque('Espérance : p=0,50 à la cote 2,50', edge(0.5, 2.5), 0.25);
presque('Espérance nulle à la cote juste', edge(0.4, 2.5), 0, 1e-12);
verifie('Espérance refuse une cote absurde', edge(0.5, 0.9), null);
presque('Kelly : p=0,50 à la cote 2,50', kelly(0.5, 2.5), 0.1666667, 1e-6);
presque('Kelly nul sans avantage', kelly(0.4, 2.5), 0, 1e-12);

// Le double critère : un edge élevé sur données minces n'est pas une value.
verifie('Value : edge 10 % et confiance 70', estValue(0.10, 70), true);
verifie('Value refusée si confiance faible', estValue(0.10, 40), false);
verifie('Value refusée si edge insuffisant', estValue(0.01, 90), false);

// ══════════════════════════════════════════════
// Score de confiance
// ══════════════════════════════════════════════
const confPleine = scoreConfiance({
  nMatchsDom: 12, nMatchsExt: 15, largeurIC: 0.05, ecartMarche: 0.01,
  champsAttendus: 3, champsManquants: 0,
});
vrai('Données complètes et modèle stable : confiance élevée', confPleine.score >= 85, `score = ${confPleine.score}`);
verifie('Aucune alerte quand tout va bien', confPleine.alertes.length, 0);

const confPauvre = scoreConfiance({
  nMatchsDom: 2, nMatchsExt: 3, largeurIC: 0.28, ecartMarche: 0.22,
  champsAttendus: 3, champsManquants: 1,
});
vrai('Données minces : confiance basse', confPauvre.score < 40, `score = ${confPauvre.score}`);
vrai('Données minces : alertes levées', confPauvre.alertes.length >= 2);
vrai('Value impossible avec une confiance basse', estValue(0.20, confPauvre.score) === false);

// Sans cote, la cohérence n'est pas inventée : elle est déclarée indisponible.
const confSansCote = scoreConfiance({
  nMatchsDom: 12, nMatchsExt: 12, largeurIC: 0.05, ecartMarche: null,
  champsAttendus: 3, champsManquants: 1,
});
verifie('Sans cote, cohérence non mesurée', confSansCote.composantes.coherence, null);
vrai('Sans cote, une alerte le signale',
  confSansCote.alertes.some(a => a.includes('cote')));

// ══════════════════════════════════════════════
// Monte Carlo
// ══════════════════════════════════════════════
const r1 = mulberry32(7), r2 = mulberry32(7);
verifie('Générateur déterministe', [r1(), r1(), r1()], [r2(), r2(), r2()]);
vrai('Générateur dans [0,1[', Array.from({ length: 200 }, () => mulberry32(3)())
  .every(v => v >= 0 && v < 1));
verifie('Quantile médian', quantile([1, 2, 3, 4, 5], 0.5), 3);
verifie('Quantile sur tableau vide', quantile([], 0.5), null);

const histo = (n, bp, bc, depuis = REF) => Array.from({ length: n }, (_, i) => ({
  date: new Date(depuis.getTime() - (i + 1) * 5 * 864e5).toISOString().slice(0, 10),
  butsMarques: bp, butsEncaisses: bc,
}));

const ligue = { moyButsDom: 1.55, moyButsExt: 1.20, moyLigue: 1.375 };
const simA = simuler({ matchsDom: histo(12, 2, 1), matchsExt: histo(12, 1, 1), ligue, ctxForces: ctx }, { iterations: 200, graine: 42 });
const simB = simuler({ matchsDom: histo(12, 2, 1), matchsExt: histo(12, 1, 1), ligue, ctxForces: ctx }, { iterations: 200, graine: 42 });
verifie('Même graine, même intervalle',
  simA.intervalles['1X2:1'], simB.intervalles['1X2:1']);
vrai('Intervalle borné dans [0,1]',
  simA.intervalles['1X2:1'].basse >= 0 && simA.intervalles['1X2:1'].haute <= 1);

// Le test qui justifie l'existence du Monte Carlo : moins de données, plus
// d'incertitude. Si cette relation ne tenait pas, l'intervalle ne mesurerait rien.
const varie = (n) => {
  const m = [];
  for (let i = 0; i < n; i++) m.push({
    date: new Date(REF.getTime() - (i + 1) * 5 * 864e5).toISOString().slice(0, 10),
    butsMarques: i % 4, butsEncaisses: (i + 1) % 3,
  });
  return m;
};
const peu     = simuler({ matchsDom: varie(4),  matchsExt: varie(4),  ligue, ctxForces: ctx }, { iterations: 300, graine: 1 });
const beaucoup = simuler({ matchsDom: varie(20), matchsExt: varie(20), ligue, ctxForces: ctx }, { iterations: 300, graine: 1 });
vrai('Moins de données → intervalle plus large',
  peu.intervalles['1X2:1'].largeur > beaucoup.intervalles['1X2:1'].largeur,
  `${peu.intervalles['1X2:1'].largeur} vs ${beaucoup.intervalles['1X2:1'].largeur}`);

// ══════════════════════════════════════════════
// Analyse complète
// ══════════════════════════════════════════════
const entree = {
  equipeDom: { nom: 'Équipe A', matchs: histo(12, 2, 1) },
  equipeExt: { nom: 'Équipe B', matchs: histo(12, 1, 2) },
  ligue: { nom: 'Ligue test', moyButsDom: 1.55, moyButsExt: 1.20 },
  cotes: { '1X2:1': 1.75, '1X2:X': 3.80, '1X2:2': 4.50, 'BTTS:oui': 1.80, 'BTTS:non': 1.95 },
  competition: 'Ligue test',
  options: { iterations: 200, graine: 42, aujourdhui: REF },
};

const a = analyserMatch(entree);
verifie('Version du modèle renseignée', a.modelVersion, '1.0.0');
vrai('Avertissement présent', a.avertissement.includes('Aucune garantie de gain'));

const un   = a.marches.find(m => m.marche === '1X2' && m.selection === '1');
const nul  = a.marches.find(m => m.marche === '1X2' && m.selection === 'X');
const deux = a.marches.find(m => m.marche === '1X2' && m.selection === '2');
presque('Analyse : 1 + X + 2 = 1', un.proba + nul.proba + deux.proba, 1, 1e-12);
vrai('Équipe dominante favorite', un.proba > deux.proba, `${un.proba} vs ${deux.proba}`);
vrai('Confiance dans [0,100]', a.confiance.score >= 0 && a.confiance.score <= 100);

// L'intervalle doit encadrer l'estimation ponctuelle, sans quoi l'un des deux ment.
for (const m of a.marches) {
  vrai(`Intervalle encadre l'estimation (${m.marche}:${m.selection})`,
    m.probaBasse <= m.proba + 1e-9 && m.proba <= m.probaHaute + 1e-9,
    `${m.probaBasse} ≤ ${m.proba} ≤ ${m.probaHaute}`);
}

vrai('Cote juste cohérente avec la probabilité', Math.abs(un.coteJuste - 1 / un.proba) < 1e-9);
vrai('Marché dévigorisé rattaché au 1X2', un.probaMarche > 0 && un.probaMarche < 1);
vrai('Espérance calculée quand la cote existe', Number.isFinite(un.edge));
const sansCoteOU = a.marches.find(m => m.marche === 'OU_2.5');
verifie('Sans cote, pas d\'espérance', sansCoteOU.edge, null);
verifie('Sans cote, pas de value', sansCoteOU.estValue, false);

// Déterminisme de bout en bout : deux analyses identiques, au chiffre près.
verifie('Analyse reproductible', JSON.stringify(analyserMatch(entree)), JSON.stringify(a));

// Aucune donnée : le modèle doit répondre « je ne sais rien », pas inventer.
const vide = analyserMatch({
  equipeDom: { nom: 'A', matchs: [] },
  equipeExt: { nom: 'B', matchs: [] },
  ligue: { moyButsDom: 1.55, moyButsExt: 1.20 },
  options: { iterations: 50, graine: 42, aujourdhui: REF },
});
presque('Sans données, λ domicile = moyenne de ligue', vide.lambdaDom, 1.55);
presque('Sans données, λ extérieur = moyenne de ligue', vide.lambdaExt, 1.20);
vrai('Sans données, confiance nulle', vide.confiance.score === 0, `score = ${vide.confiance.score}`);
verifie('Sans données, aucun intervalle publié', vide.marches[0].probaBasse, null);
verifie('Sans données, intervalle déclaré non fiable', vide.intervalleFiable, false);
vrai('Sans données, alertes explicites', vide.confiance.alertes.length >= 2);
vrai('Sans données, aucune value déclarée', vide.marches.every(m => m.estValue === false));

// Entrées invalides refusées franchement.
let leve = false;
try { analyserMatch({ equipeDom: { nom: 'A' }, equipeExt: { nom: 'B' }, ligue: {} }); }
catch { leve = true; }
verifie('Moyennes de ligue manquantes refusées', leve, true);


// ══════════════════════════════════════════════
// Normalisation des données entrantes
// ══════════════════════════════════════════════
// Ce qui entre en base décide de ce que le modèle croira. Chaque règle de
// rejet ci-dessous protège d'une corruption qui serait ensuite invisible.

const fixtureOK = {
  sport: 'Football', competition: 'Ligue 1', codeCompet: 'FL1', fixtureId: 12345,
  homeId: 'fd:521', awayId: 'fd:548', home: 'Lille', away: 'Nantes',
  dateISO: '2026-09-12', debutUTC: '2026-09-12T19:00:00Z',
  status: 'FT', homeGoals: 2, awayGoals: 1, source: 'football-data',
};

const ligne = ligneDepuisFixture(fixtureOK);
verifie('Rencontre valide retenue', ligne?.equipe_dom_id, 'fd:521');
verifie('Score conservé', [ligne?.buts_dom, ligne?.buts_ext], [2, 1]);
verifie('Identifiant de source conservé', ligne?.source_match_id, '12345');
verifie('Code compétition conservé', ligne?.competition_code, 'FL1');

// Un match non terminé n'a pas de score définitif : le retenir figerait un
// score de mi-temps comme résultat final.
verifie('Match non terminé écarté', ligneDepuisFixture({ ...fixtureOK, status: 'NS' }), null);
verifie('Match en cours écarté',    ligneDepuisFixture({ ...fixtureOK, status: 'LIVE' }), null);
verifie('Score absent écarté',      ligneDepuisFixture({ ...fixtureOK, homeGoals: null }), null);

// Sans identifiant, l'équipe serait indexée par nom — le piège documenté
// dans sources.js:449, qui confondait Vitória SC et Vitória.
verifie('Sans identifiant domicile, écarté', ligneDepuisFixture({ ...fixtureOK, homeId: null }), null);
verifie('Sans identifiant extérieur, écarté', ligneDepuisFixture({ ...fixtureOK, awayId: null }), null);
verifie('Équipe contre elle-même écartée', ligneDepuisFixture({ ...fixtureOK, awayId: 'fd:521' }), null);

// Le modèle est calibré sur le football. Un score de basket ferait exploser
// les moyennes de la « ligue » sans que rien ne le signale.
verifie('Basket écarté', ligneDepuisFixture({ ...fixtureOK, sport: 'Basketball' }), null);

// Une seule source mémorisée. Les identifiants sont cloisonnés par source
// (fd: / af: / tsdb:) : mémoriser plusieurs sources ferait exister la même
// équipe sous deux identités, chacune avec la moitié de son historique.
// dedupe() ne protège que dans la journée, pas d'un jour à l'autre.
verifie('Une seule source mémorisée', [...SOURCES_MEMORISEES], ['football-data']);
verifie('TheSportsDB écarté',  ligneDepuisFixture({ ...fixtureOK, source: 'thesportsdb', homeId: 'tsdb:1', awayId: 'tsdb:2' }), null);
verifie('API-Football écarté', ligneDepuisFixture({ ...fixtureOK, source: 'api-football', homeId: 'af:1', awayId: 'af:2' }), null);
verifie('The Odds API écarté', ligneDepuisFixture({ ...fixtureOK, source: 'odds-api' }), null);
verifie('Source absente écartée', ligneDepuisFixture({ ...fixtureOK, source: undefined }), null);

verifie('Date absente écartée', ligneDepuisFixture({ ...fixtureOK, dateISO: '', debutUTC: null }), null);
verifie('Date malformée écartée', ligneDepuisFixture({ ...fixtureOK, dateISO: '12/09/2026', debutUTC: null }), null);
verifie('Score négatif écarté', ligneDepuisFixture({ ...fixtureOK, homeGoals: -1 }), null);
verifie('Score non entier écarté', ligneDepuisFixture({ ...fixtureOK, homeGoals: 1.5 }), null);
verifie('Entrée nulle écartée', ligneDepuisFixture(null), null);

// Sans identifiant de rencontre, la ligne reste valide : l'index unique
// (jour, équipe dom, équipe ext) prend alors le relais contre les doublons.
verifie('Sans fixtureId, rencontre conservée',
  ligneDepuisFixture({ ...fixtureOK, fixtureId: null })?.source_match_id, null);

// Date reprise du coup d'envoi quand dateISO manque.
verifie('Date déduite du coup d\'envoi',
  ligneDepuisFixture({ ...fixtureOK, dateISO: '' })?.joue_le, '2026-09-12');

// ── Lecture des buts selon le camp ──
// Inverser marqués et encaissés inverserait attaque et défense : une
// équipe solide deviendrait une passoire, sans la moindre erreur visible.
const lignesBase = [
  { joue_le: '2026-09-12', equipe_dom_id: 'A', equipe_ext_id: 'B', equipe_dom: 'Alpha', equipe_ext: 'Beta', buts_dom: 3, buts_ext: 1 },
  { joue_le: '2026-09-05', equipe_dom_id: 'C', equipe_ext_id: 'A', equipe_dom: 'Gamma', equipe_ext: 'Alpha', buts_dom: 0, buts_ext: 2 },
];
const histA = versHistorique(lignesBase, 'A');
verifie('Deux rencontres pour Alpha', histA.length, 2);
verifie('À domicile : 3 marqués, 1 encaissé', [histA[0].butsMarques, histA[0].butsEncaisses], [3, 1]);
verifie('À l\'extérieur : 2 marqués, 0 encaissé', [histA[1].butsMarques, histA[1].butsEncaisses], [2, 0]);
verifie('Camp identifié', [histA[0].domicile, histA[1].domicile], [true, false]);
verifie('Adversaire identifié', [histA[0].adversaire, histA[1].adversaire], ['Beta', 'Gamma']);
verifie('Équipe absente : historique vide', versHistorique(lignesBase, 'Z').length, 0);

// La date peut arriver en objet Date depuis pg : elle doit ressortir en ISO
// court, faute de quoi la pondération par ancienneté échoue silencieusement.
const histDate = versHistorique(
  [{ joue_le: new Date('2026-09-12T00:00:00Z'), equipe_dom_id: 'A', equipe_ext_id: 'B', buts_dom: 1, buts_ext: 0 }], 'A');
verifie('Date pg convertie en ISO', histDate[0].date, '2026-09-12');

// ── Moyennes de ligue ──
const peuDeMatchs = moyennesDepuisLignes([{ buts_dom: 3, buts_ext: 0 }]);
verifie('Trop peu de matchs : repli sur la valeur par défaut',
  [peuDeMatchs.moyButsDom, peuDeMatchs.mesuree], [MOY_DOM_DEFAUT, false]);
vrai('Le repli ne se déguise pas en mesure', peuDeMatchs.mesuree === false);

const assez = moyennesDepuisLignes(Array.from({ length: 40 }, () => ({ buts_dom: 2, buts_ext: 1 })));
verifie('Moyennes mesurées sur 40 matchs',
  [assez.moyButsDom, assez.moyButsExt, assez.mesuree], [2, 1, true]);
verifie('Aucune donnée : repli', moyennesDepuisLignes([]).moyButsExt, MOY_EXT_DEFAUT);


// ══════════════════════════════════════════════
// Backtest — la notation du modèle contre le réel
// ══════════════════════════════════════════════

verifie('Victoire domicile',   issueReelle(2, 1), '1');
verifie('Victoire extérieur',  issueReelle(0, 3), '2');
verifie('Match nul',           issueReelle(1, 1), 'X');

// Repères du hasard, calculés à la main :
//   log-loss d'un modèle uniforme sur 3 issues = -ln(1/3) = ln 3 = 1,098612
//   Brier multiclasse du même = (1/3-1)² + (1/3)² + (1/3)² = 4/9+1/9+1/9 = 2/3
presque('Log-loss du hasard', HASARD_1X2.logLoss, 1.0986123, 1e-6);
presque('Brier du hasard',    HASARD_1X2.brier, 0.6666667, 1e-6);

const parCleTest = (p1, pX, p2, over, btts) => ({
  '1X2:1': p1, '1X2:X': pX, '1X2:2': p2,
  'OU_2.5:over': over, 'OU_2.5:under': 1 - over,
  'BTTS:oui': btts, 'BTTS:non': 1 - btts,
});

const ligneA = noterRencontre({ butsDom: 2, butsExt: 0 }, parCleTest(0.5, 0.3, 0.2, 0.6, 0.55));
verifie('Issue relevée',            ligneA.issue, '1');
verifie('Favori identifié',         ligneA.favori, '1');
verifie('Favori juste',             ligneA.favoriJuste, true);
presque('Probabilité de l\'issue',  ligneA.probaIssue, 0.5);
verifie('Over 2,5 : 2 buts = non',  ligneA.over.reel, false);
verifie('BTTS : 2-0 = non',         ligneA.btts.reel, false);

const ligneB = noterRencontre({ butsDom: 1, butsExt: 1 }, parCleTest(0.2, 0.3, 0.5, 0.4, 0.5));
verifie('Favori faux quand le nul sort', ligneB.favoriJuste, false);
verifie('Favori était le 2',             ligneB.favori, '2');
presque('Probabilité du nul retenue',    ligneB.probaIssue, 0.3);
verifie('BTTS : 1-1 = oui',              ligneB.btts.reel, true);

const ligneC = noterRencontre({ butsDom: 3, butsExt: 1 }, parCleTest(0.6, 0.25, 0.15, 0.7, 0.6));
verifie('Over 2,5 : 4 buts = oui', ligneC.over.reel, true);

// ── Agrégats, calculés à la main sur A et B ──
// log-loss = (−ln 0,5 − ln 0,3) / 2 = (0,693147 + 1,203973) / 2 = 0,948560
// Brier A  = (0,5−1)² + 0,3² + 0,2²       = 0,25 + 0,09 + 0,04 = 0,38
// Brier B  = 0,2² + (0,3−1)² + 0,5²       = 0,04 + 0,49 + 0,25 = 0,78
// Brier    = (0,38 + 0,78) / 2 = 0,58
const res = resumer([ligneA, ligneB]);
verifie('Effectif',            res.n, 2);
presque('Taux du favori',      res.tauxFavori, 0.5);
presque('Log-loss',            res.logLoss, 0.9485599, 1e-6);
presque('Brier multiclasse',   res.brier, 0.58, 1e-9);
// Brier Over : A est un 2-0, donc DEUX buts, donc Over 2,5 faux — comme
// l'affirme le contrôle plus haut. B est un 1-1, faux également.
//   ((0,6−0)² + (0,4−0)²) / 2 = (0,36 + 0,16) / 2 = 0,26
presque('Brier Over 2,5',      res.brierOver, 0.26, 1e-9);
verifie('Résumé d\'un ensemble vide', resumer([]).n, 0);

// Un modèle parfait doit sortir un log-loss et un Brier nuls.
const parfait = noterRencontre({ butsDom: 2, butsExt: 0 }, parCleTest(1, 0, 0, 1, 0));
const resParfait = resumer([parfait]);
presque('Modèle parfait : log-loss nul', resParfait.logLoss, 0, 1e-9);
presque('Modèle parfait : Brier nul',    resParfait.brier, 0, 1e-9);

// Un modèle certain ET faux doit être puni lourdement — c'est tout l'intérêt
// du log-loss, et la raison de ne PAS plafonner la probabilité à 0,04.
const certainEtFaux = noterRencontre({ butsDom: 0, butsExt: 2 }, parCleTest(0.999, 0.0005, 0.0005, 0.5, 0.5));
vrai('Certitude fausse lourdement punie', resumer([certainEtFaux]).logLoss > 7,
  `log-loss = ${resumer([certainEtFaux]).logLoss}`);

// ── Courbe de fiabilité ──
// Trois sélections par rencontre sont versées, pas seulement le favori.
const paniersA = paniersCalibration([ligneA]);
verifie('Trois observations par rencontre',
  paniersA.reduce((s, b) => s + b.n, 0), 3);

// Les faibles probabilités DOIVENT apparaître : Prono-App les jetait
// (paniers démarrant à 35 %), ce qui masquait la moitié de la courbe.
vrai('Les probabilités sous 35 % sont mesurées',
  paniersA.some(b => b.annonce < 0.35), JSON.stringify(paniersA.map(b => b.libelle)));

// La probabilité annoncée est la MOYENNE du panier, jamais son milieu.
// Ici deux observations à 0,51 et 0,52 : moyenne 0,515, milieu 0,55.
const deuxProches = [
  { probas: { '1': 0.51, 'X': 0.24, '2': 0.25 }, issue: '1' },
  { probas: { '1': 0.52, 'X': 0.24, '2': 0.24 }, issue: 'X' },
];
const panier5060 = paniersCalibration(deuxProches).find(b => b.libelle === '50–60 %');
presque('Annoncé = moyenne du panier, pas son milieu', panier5060.annonce, 0.515, 1e-9);
verifie('Effectif du panier', panier5060.n, 2);
// Une seule des deux sélections à ~51 % s'est réalisée → 50 %.
presque('Réalisé mesuré sur le panier', panier5060.realise, 0.5, 1e-9);

// Calibration parfaite : sur 100 tirages annoncés à 50 %, 50 se réalisent.
const calibres = [];
for (let i = 0; i < 100; i++) {
  calibres.push({ probas: { '1': 0.5, 'X': 0.3, '2': 0.2 }, issue: i % 2 === 0 ? '1' : 'X' });
}
const paniersCal = paniersCalibration(calibres);
const b50 = paniersCal.find(b => b.libelle === '50–60 %');
presque('Modèle calibré : annoncé = réalisé', b50.ecart, 0, 1e-9);

verifie('ECE sur une liste vide', ecartCalibration([]), null);
presque('ECE pondéré par l\'effectif',
  ecartCalibration([{ n: 90, ecart: 0.01 }, { n: 10, ecart: 0.1 }]), 0.019, 1e-9);


// ══════════════════════════════════════════════
// Étalon du taux de base — la vraie barre à franchir
// ══════════════════════════════════════════════
//
// Le premier passage du backtest a rendu un ✅ sur un modèle qui n'avait
// aucun pouvoir discriminant : log-loss 1,083 contre 1,099 pour le hasard
// uniforme, mais aucune probabilité au-dessus de 60 %. Il était calibré
// parce qu'il ne s'engageait jamais. Ces contrôles verrouillent la mesure
// qui manquait.

const rencontres4 = [
  noterRencontre({ butsDom: 2, butsExt: 0 }, parCleTest(0.5, 0.3, 0.2, 0.6, 0.5)),   // 1, over non, btts non
  noterRencontre({ butsDom: 3, butsExt: 1 }, parCleTest(0.5, 0.3, 0.2, 0.6, 0.5)),   // 1, over oui, btts oui
  noterRencontre({ butsDom: 1, butsExt: 1 }, parCleTest(0.5, 0.3, 0.2, 0.6, 0.5)),   // X, over non, btts oui
  noterRencontre({ butsDom: 0, butsExt: 2 }, parCleTest(0.5, 0.3, 0.2, 0.6, 0.5)),   // 2, over non, btts non
];
const etalon4 = etalonTauxDeBase(rencontres4);

presque('Fréquence du 1',  etalon4.taux['1'], 0.5);
presque('Fréquence du X',  etalon4.taux['X'], 0.25);
presque('Fréquence du 2',  etalon4.taux['2'], 0.25);
presque('Taux Over relevé',  etalon4.tauxOver, 0.25);
presque('Taux BTTS relevé',  etalon4.tauxBtts, 0.5);

// Calculé à la main :
//   log-loss = −(2·ln 0,5 + ln 0,25 + ln 0,25) / 4 = 4,158883 / 4 = 1,039721
presque('Log-loss du taux de base', etalon4.logLoss, 1.0397208, 1e-6);
// Brier : victoire dom. → (0,5−1)² + 0,25² + 0,25² = 0,375 (deux fois)
//         nul          → 0,5² + (0,25−1)² + 0,25² = 0,875
//         victoire ext.→ 0,5² + 0,25² + (0,25−1)² = 0,875
//         (0,375×2 + 0,875 + 0,875) / 4 = 2,5 / 4 = 0,625
presque('Brier du taux de base', etalon4.brier, 0.625, 1e-9);
// Brier d'une constante p sur une base q : q(1−p)² + (1−q)p², ici q = p.
//   Over : 0,25×0,5625 + 0,75×0,0625 = 0,1875
presque('Brier Over du taux de base', etalon4.brierOver, 0.1875, 1e-9);
presque('Brier BTTS du taux de base', etalon4.brierBtts, 0.25, 1e-9);
presque('Barre « toujours le domicile »', etalon4.tauxToujoursDomicile, 0.5);
verifie('Étalon sur ensemble vide', etalonTauxDeBase([]), null);

// LE contrôle qui compte : un modèle qui annonce exactement les fréquences
// de base ne doit dégager AUCUN gain. C'est la définition de « n'apporte
// rien », et c'est exactement ce qu'un ECE nul ne sait pas détecter.
const platEtCalibre = [
  noterRencontre({ butsDom: 2, butsExt: 0 }, parCleTest(0.5, 0.25, 0.25, 0.5, 0.5)),
  noterRencontre({ butsDom: 3, butsExt: 1 }, parCleTest(0.5, 0.25, 0.25, 0.5, 0.5)),
  noterRencontre({ butsDom: 1, butsExt: 1 }, parCleTest(0.5, 0.25, 0.25, 0.5, 0.5)),
  noterRencontre({ butsDom: 0, butsExt: 2 }, parCleTest(0.5, 0.25, 0.25, 0.5, 0.5)),
];
const resPlat = resumer(platEtCalibre);
const etalonPlat = etalonTauxDeBase(platEtCalibre);
presque('Modèle plat : log-loss identique à son étalon', resPlat.logLoss, etalonPlat.logLoss, 1e-12);
presque('Modèle plat : gain nul', gainRelatif(resPlat.logLoss, etalonPlat.logLoss), 0, 1e-12);
// Et pourtant sa calibration est parfaite — d'où le piège.
presque('Modèle plat : ECE nul malgré tout',
  ecartCalibration(paniersCalibration(platEtCalibre)), 0, 1e-9);

presque('Gain positif quand le modèle fait mieux', gainRelatif(0.9, 1.0), 0.1, 1e-12);
presque('Gain négatif quand il fait moins bien',   gainRelatif(1.1, 1.0), -0.1, 1e-12);
verifie('Gain indéfini sans étalon', gainRelatif(0.9, 0), null);


// ══════════════════════════════════════════════
// Rejeu chronologique — l'invariant qui rend la mesure valable
// ══════════════════════════════════════════════
//
// Ces contrôles tournent sur des données fabriquées, donc sans base : c'est
// la seule façon de vérifier le rejeu avant de le lancer sur la production.

function rencontresSynthetiques(nEquipes = 8, nJournees = 14) {
  const out = [];
  let jour = 0;
  for (let j = 0; j < nJournees; j++) {
    for (let e = 0; e < nEquipes; e += 2) {
      const dom = (e + j) % nEquipes;
      const ext = (e + j + 1 + Math.floor(j / 2)) % nEquipes;
      if (dom === ext) continue;
      jour += 3;
      out.push({
        joue_le: new Date(Date.UTC(2026, 2, 1) + jour * 864e5).toISOString().slice(0, 10),
        competition: 'Test', competition_code: 'TST',
        equipe_dom_id: `t${dom}`, equipe_ext_id: `t${ext}`,
        equipe_dom: `Équipe ${dom}`, equipe_ext: `Équipe ${ext}`,
        // Scores déterministes, avec une force décroissante par indice :
        // l'équipe 0 marque plus que l'équipe 7.
        buts_dom: (dom + j) % 4, buts_ext: (ext + j) % 3,
      });
    }
  }
  return out;
}

const synth = rencontresSynthetiques();
vrai('Jeu synthétique non vide', synth.length > 40, `${synth.length} rencontres`);

const rejeuComplet = rejouer(synth, { seuil: 3 });
vrai('Le rejeu note quelque chose', rejeuComplet.notees.length > 0,
  `${rejeuComplet.notees.length} notées, ${rejeuComplet.ignorees} ignorées`);
verifie('Tout est noté ou ignoré, rien ne disparaît',
  rejeuComplet.notees.length + rejeuComplet.ignorees, synth.length);

// LE contrôle central : aucune fuite du futur. Noter les 30 premières
// rencontres doit donner EXACTEMENT le même résultat que noter les 30
// premières d'un rejeu complet. Si une seule valeur diffère, c'est qu'une
// rencontre postérieure a influencé une prédiction antérieure.
const rejeuPartiel = rejouer(synth.slice(0, 30), { seuil: 3 });
const communes = Math.min(rejeuPartiel.notees.length, rejeuComplet.notees.length);
vrai('Au moins une rencontre commune à comparer', communes > 0, `${communes}`);
let fuiteDetectee = false;
for (let i = 0; i < communes; i++) {
  const a = rejeuPartiel.notees[i], b = rejeuComplet.notees[i];
  if (a.affiche !== b.affiche || Math.abs(a.probas['1'] - b.probas['1']) > 1e-12) {
    fuiteDetectee = true;
    break;
  }
}
verifie('Aucune fuite du futur dans le rejeu', fuiteDetectee, false);

// Le seuil est respecté : rien n'est noté avec moins d'historique qu'exigé.
const seuilHaut = rejouer(synth, { seuil: 6 });
vrai('Seuil respecté sur les deux équipes',
  seuilHaut.notees.every(r => r.nDom >= 6 && r.nExt >= 6));
vrai('Un seuil plus haut note moins de rencontres',
  seuilHaut.notees.length < rejeuComplet.notees.length,
  `${seuilHaut.notees.length} contre ${rejeuComplet.notees.length}`);

// Déterminisme : deux rejeux identiques, au bit près.
verifie('Rejeu reproductible',
  JSON.stringify(rejouer(synth, { seuil: 3 }).notees),
  JSON.stringify(rejeuComplet.notees));

// Séparation domicile / extérieur : le seuil porte alors sur les seuls
// matchs du bon lieu, donc moins de rencontres franchissent la barre.
const parLieu = rejouer(synth, { seuil: 3, separerLieu: true });
vrai('La séparation par lieu est plus exigeante en données',
  parLieu.notees.length <= rejeuComplet.notees.length,
  `${parLieu.notees.length} contre ${rejeuComplet.notees.length}`);
vrai('Les probabilités restent valides avec séparation',
  parLieu.notees.every(r => Math.abs(r.probas['1'] + r.probas['X'] + r.probas['2'] - 1) < 1e-9));

// Les paramètres changent réellement le résultat — sinon le balayage
// mesurerait du bruit et retiendrait n'importe quoi.
const rhoNul = rejouer(synth, { seuil: 3, rho: 0 });
const rhoFort = rejouer(synth, { seuil: 3, rho: -0.15 });
vrai('Rho modifie la probabilité du nul',
  Math.abs(rhoNul.notees[0].probas['X'] - rhoFort.notees[0].probas['X']) > 1e-6);
// Le rétrécissement ne tire PAS vers 33/33/33 — il tire vers le taux de
// base du championnat, avantage du terrain compris. La première écriture de
// ce contrôle supposait l'inverse et a échoué : k=20 donnait P(1) = 0,452
// contre 0,403 à k=0, soit PLUS loin de 1/3, pas moins.
//
// C'est la propriété qui explique le verdict du backtest : plus k est fort,
// plus le modèle dit la même chose sur tous les matchs, et plus il converge
// vers le prédicteur sans information qu'il est censé battre. La bonne
// mesure est donc la DISPERSION des probabilités entre rencontres.
const ecartType = (xs) => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
};
const kFaible = rejouer(synth, { seuil: 3, k: 0 });
const kFort = rejouer(synth, { seuil: 3, k: 20 });
const dispFaible = ecartType(kFaible.notees.map(r => r.probas['1']));
const dispFort = ecartType(kFort.notees.map(r => r.probas['1']));
vrai('Un rétrécissement fort uniformise les prédictions',
  dispFort < dispFaible,
  `dispersion k=0 : ${dispFaible.toFixed(4)}, k=20 : ${dispFort.toFixed(4)}`);
vrai('Sans rétrécissement, le modèle s\'engage davantage',
  dispFaible > 0.02, `dispersion = ${dispFaible.toFixed(4)}`);

// Une fenêtre glissante courte doit écarter les rencontres trop anciennes.
const fenetreCourte = rejouer(synth, { seuil: 3, fenetreJours: 20 });
vrai('Une fenêtre courte réduit l\'historique retenu',
  fenetreCourte.notees.length <= rejeuComplet.notees.length);


// ══════════════════════════════════════════════
// Significativité — un pourcentage sans intervalle trompe
// ══════════════════════════════════════════════
//
// Le balayage a rendu « +1,89 % en validation » sur 90 rencontres, alors
// que 224 combinaisons sur 240 faisaient PIRE que le taux de base sur la
// même période. Ces contrôles verrouillent l'intervalle qui manquait.

// Un modèle qui annonce exactement les fréquences de base : écart nul, et
// surtout NON significatif — l'intervalle doit contenir zéro.
const memeQueBase = [];
for (let i = 0; i < 120; i++) {
  const scores = [[2, 0], [3, 1], [1, 1], [0, 2]][i % 4];
  memeQueBase.push(noterRencontre({ butsDom: scores[0], butsExt: scores[1] },
    parCleTest(0.5, 0.25, 0.25, 0.5, 0.5)));
}
const compBase = comparerAuTauxDeBase(memeQueBase);
presque('Modèle identique au taux de base : écart nul', compBase.moyenne, 0, 1e-12);
verifie('Et donc non significatif', compBase.significatif, false);
vrai('L\'intervalle contient zéro', compBase.basse <= 0 && compBase.haute >= 0);

// Un modèle qui voit juste à chaque fois doit ressortir significatif.
const clairvoyant = [];
for (let i = 0; i < 120; i++) {
  const scores = [[2, 0], [3, 1], [1, 1], [0, 2]][i % 4];
  const issue = issueReelle(scores[0], scores[1]);
  const p = { '1': 0.1, 'X': 0.1, '2': 0.1 };
  p[issue] = 0.8;
  clairvoyant.push(noterRencontre({ butsDom: scores[0], butsExt: scores[1] },
    parCleTest(p['1'], p['X'], p['2'], 0.5, 0.5)));
}
const compBon = comparerAuTauxDeBase(clairvoyant);
vrai('Un modèle clairvoyant est significatif', compBon.significatif,
  `IC [${compBon.basse.toFixed(4)} ; ${compBon.haute.toFixed(4)}]`);
vrai('Sa borne basse est strictement positive', compBon.basse > 0);
vrai('Son gain relatif est net', compBon.gain > 0.2, `gain = ${compBon.gain}`);

// Un modèle systématiquement à côté doit ressortir négatif, pas « non concluant ».
const aCote = [];
for (let i = 0; i < 120; i++) {
  const scores = [[2, 0], [3, 1], [1, 1], [0, 2]][i % 4];
  const issue = issueReelle(scores[0], scores[1]);
  const p = { '1': 0.45, 'X': 0.45, '2': 0.45 };
  p[issue] = 0.1;
  const total = p['1'] + p['X'] + p['2'];
  aCote.push(noterRencontre({ butsDom: scores[0], butsExt: scores[1] },
    parCleTest(p['1'] / total, p['X'] / total, p['2'] / total, 0.5, 0.5)));
}
const compMauvais = comparerAuTauxDeBase(aCote);
vrai('Un mauvais modèle a une borne haute négative', compMauvais.haute < 0,
  `IC [${compMauvais.basse.toFixed(4)} ; ${compMauvais.haute.toFixed(4)}]`);
verifie('Et n\'est évidemment pas significatif', compMauvais.significatif, false);

// Reproductible : même graine, même intervalle. Sans quoi deux lectures du
// même backtest donneraient deux verdicts.
verifie('Bootstrap déterministe',
  comparerAuTauxDeBase(clairvoyant).basse, compBon.basse);

// Un échantillon minuscule ne doit pas produire de verdict du tout.
verifie('Trop peu de rencontres : pas de test', comparerAuTauxDeBase(memeQueBase.slice(0, 10)), null);

// L'ordre des rencontres ne change pas la mesure.
presque('Insensible à l\'ordre',
  comparerAuTauxDeBase([...clairvoyant].reverse()).moyenne, compBon.moyenne, 1e-12);


// ══════════════════════════════════════════════
// Audit de Victor — le rendement, pas le taux de réussite
// ══════════════════════════════════════════════

presque('Pari gagné à la cote 2,50', gainPari(true, 2.5), 1.5);
presque('Pari perdu',                gainPari(false, 2.5), -1);
verifie('Cote invalide',             gainPari(true, 0.9), null);
verifie('Cote absente',              gainPari(true, null), null);

// Le contrôle qui dit tout : 70 % de réussite à la cote 1,20 FAIT PERDRE.
// Sept gains de 0,20 contre trois pertes de 1 → −1,60 sur 10 mises.
const septSurDix = [
  ...Array.from({ length: 7 }, () => ({ correct: true, cote: 1.20 })),
  ...Array.from({ length: 3 }, () => ({ correct: false, cote: 1.20 })),
];
const resSept = resumerParis(septSurDix);
presque('70 % de réussite…',            resSept.tauxReussite, 0.7);
presque('…et pourtant un rendement négatif', resSept.roi, -0.16, 1e-9);
presque('Gain total',                   resSept.gainTotal, -1.6, 1e-9);
// À la cote 1,20 il faut gagner 1/1,20 = 83,3 % pour être à l'équilibre.
presque('Seuil de rentabilité', resSept.tauxRentabilite, 0.8333333, 1e-6);
vrai('Le taux de réussite est sous le seuil', resSept.tauxReussite < resSept.tauxRentabilite);

// Et l'inverse : 40 % de réussite à la cote 3,00 fait GAGNER.
const quatreSurDix = [
  ...Array.from({ length: 4 }, () => ({ correct: true, cote: 3.00 })),
  ...Array.from({ length: 6 }, () => ({ correct: false, cote: 3.00 })),
];
const resQuatre = resumerParis(quatreSurDix);
presque('40 % de réussite…',                 resQuatre.tauxReussite, 0.4);
presque('…et un rendement positif', resQuatre.roi, 0.2, 1e-9);

presque('Équilibre exact', resumerParis([
  { correct: true, cote: 2.0 }, { correct: false, cote: 2.0 },
]).roi, 0, 1e-12);
verifie('Ensemble vide', resumerParis([]).n, 0);
verifie('Paris sans cote écartés', resumerParis([{ correct: true, cote: null }]).n, 0);

// ── Le rendement est-il distinguable de zéro ? ──
const rnd = () => mulberry32(11)();
const alea = mulberry32(11);
const gagnantNet = Array.from({ length: 200 }, (_, i) => ({ correct: i % 2 === 0, cote: 2.6 }));
const bsGagnant = bootstrapRoi(gagnantNet, { iterations: 500, rnd: mulberry32(3) });
vrai('Un rendement franchement positif est détecté', bsGagnant.rentable,
  `IC [${bsGagnant.basse.toFixed(3)} ; ${bsGagnant.haute.toFixed(3)}]`);

const perdantNet = Array.from({ length: 200 }, (_, i) => ({ correct: i % 5 === 0, cote: 1.5 }));
const bsPerdant = bootstrapRoi(perdantNet, { iterations: 500, rnd: mulberry32(3) });
vrai('Un rendement franchement négatif est détecté', bsPerdant.perdant,
  `IC [${bsPerdant.basse.toFixed(3)} ; ${bsPerdant.haute.toFixed(3)}]`);
vrai('Et il n\'est pas déclaré rentable', bsPerdant.rentable === false);

// À l'équilibre, l'intervalle doit contenir zéro : ni rentable, ni perdant.
const equilibre = Array.from({ length: 200 }, (_, i) => ({ correct: i % 2 === 0, cote: 2.0 }));
const bsEquilibre = bootstrapRoi(equilibre, { iterations: 500, rnd: mulberry32(3) });
verifie('À l\'équilibre : pas rentable', bsEquilibre.rentable, false);
verifie('À l\'équilibre : pas perdant',  bsEquilibre.perdant, false);

verifie('Trop peu de paris : pas de verdict',
  bootstrapRoi(equilibre.slice(0, 10), { iterations: 100, rnd: mulberry32(3) }), null);
verifie('Sans générateur : pas de verdict', bootstrapRoi(equilibre, { iterations: 100 }), null);

// ── Les bandes de confiance tiennent-elles leur promesse ? ──
const paris = [
  // « Très élevée » promet ≥ 75 % : 6 sur 10 ne suffit pas.
  ...Array.from({ length: 6 },  () => ({ correct: true,  cote: 1.5, confianceScore: 5 })),
  ...Array.from({ length: 4 },  () => ({ correct: false, cote: 1.5, confianceScore: 5 })),
  // « Élevée » promet 65–75 % : 7 sur 10 tient.
  ...Array.from({ length: 7 },  () => ({ correct: true,  cote: 2.0, confianceScore: 4 })),
  ...Array.from({ length: 3 },  () => ({ correct: false, cote: 2.0, confianceScore: 4 })),
];
const bandes = verifierBandes(paris);
const b5 = bandes.find(b => b.score === 5);
const b4 = bandes.find(b => b.score === 4);
verifie('Promesse de la bande 5', b5.promesse, '≥ 75 %');
presque('Réalisé de la bande 5',  b5.realise, 0.6);
verifie('Bande 5 : promesse NON tenue', b5.tientPromesse, false);
presque('Écart à la promesse', b5.ecart, -0.15, 1e-9);
verifie('Bande 4 : promesse tenue', b4.tientPromesse, true);
verifie('Bandes sans données ignorées', bandes.some(b => b.score === 3), false);

// Faire mieux que promis n'est pas un manquement.
const surperformante = Array.from({ length: 20 }, (_, i) => ({ correct: i < 19, cote: 1.5, confianceScore: 4 }));
verifie('Dépasser la promesse la tient', verifierBandes(surperformante)[0].tientPromesse, true);

// L'échelle doit au moins être ordonnée : 5 passe plus souvent que 4.
verifie('Échelle ordonnée détectée', echelleOrdonnee([
  { score: 5, n: 20, realise: 0.80 }, { score: 4, n: 20, realise: 0.70 }, { score: 3, n: 20, realise: 0.60 },
]), true);
verifie('Échelle inversée détectée', echelleOrdonnee([
  { score: 5, n: 20, realise: 0.55 }, { score: 4, n: 20, realise: 0.70 },
]), false);
verifie('Pas assez de données pour juger l\'échelle', echelleOrdonnee([{ score: 5, n: 3, realise: 0.9 }]), null);

verifie('Bande 5 : borne annoncée', BANDES[5].min, 0.75);

// ══════════════════════════════════════════════
// CLV — Victor bat-il la cote de clôture ?
// ══════════════════════════════════════════════
verifie('CLV : 1X2 mesurable', familleMarche('1X2:HOME'), '1X2');
verifie('CLV : double chance mesurable', familleMarche('DC:12'), 'DC');
verifie('CLV : +2,5 buts mesurable', familleMarche('OU:OVER:2.5'), 'OU2.5');
verifie('CLV : +3,5 buts absent des fichiers', familleMarche('OU:OVER:3.5'), null);
verifie('CLV : code vide', familleMarche(''), null);

// Exchange : 2,00 / 3,50 / 4,00 → 0,5 + 0,285714 + 0,25 = 1,035714
// P(dom) juste = 0,5 / 1,035714 = 0,482759 ; P(ext) = 0,25 / 1,035714 = 0,241379
const ligneClv = {
  BFECH: '2.00', BFECD: '3.50', BFECA: '4.00', 'BFEC>2.5': '1.90', 'BFEC<2.5': '2.00',
  AvgCH: '1.95', AvgCD: '3.40', AvgCA: '3.80', 'AvgC>2.5': '1.85', 'AvgC<2.5': '1.95',
};
const pDom = prixCloture(ligneClv, '1X2:HOME');
presque('CLV : probabilité juste du domicile', pDom.probaJuste, 0.482759, 1e-6);
verifie('CLV : référence la plus juste retenue', pDom.reference, 'Betfair Exchange');
presque('CLV : double chance 12 = dom + ext', prixCloture(ligneClv, 'DC:12').probaJuste, 0.482759 + 0.241379, 1e-6);
// Over 1,90 / Under 2,00 : 0,526316 / (0,526316 + 0,5) = 0,512821
presque('CLV : +2,5 buts dévigorisé', prixCloture(ligneClv, 'OU:OVER:2.5').probaJuste, 0.512821, 1e-6);

// Cote publiée 2,10 sur le domicile : 2,10 × 0,482759 − 1 = +0,013793 ; mouvement 2,10 / 1,95 − 1
const cDom = clvPari(2.10, ligneClv, '1X2:HOME');
presque('CLV : valeur à la cote publiée', cDom.valeur, 0.013793, 1e-6);
presque('CLV : mouvement du marché', cDom.mouvement, 2.10 / 1.95 - 1, 1e-9);
presque('CLV : sous le prix juste = négatif', clvPari(1.90, ligneClv, '1X2:HOME').valeur, 1.90 * 0.482759 - 1, 1e-6);

const sansExchange = { AvgCH: '2.00', AvgCD: '3.50', AvgCA: '4.00' };
verifie('CLV : repli sur la moyenne du marché', prixCloture(sansExchange, '1X2:AWAY').reference, 'moyenne marché');
verifie('CLV : marché incomplet refusé', prixCloture({ BFECH: '2.0', BFECD: '3.5' }, '1X2:HOME').erreur, 'cote de clôture absente');
verifie('CLV : marché non couvert', clvPari(2.0, ligneClv, 'OU:OVER:3.5').erreur, 'marché non couvert');
verifie('CLV : cote publiée invalide', clvPari(null, ligneClv, '1X2:HOME').erreur, 'cote publiée invalide');

// Verdicts : rien sous 30 paris, et seulement si l'intervalle exclut zéro.
const rndClv = mulberry32(7);
const serie = (n, f) => Array.from({ length: n }, (_, i) => ({ valeur: f(i), mouvement: f(i) }));
verifie('CLV : sous 30 paris, pas de verdict', resumerClv(serie(N_MIN_VERDICT - 1, () => 0.05), { rnd: rndClv }).verdict, 'insuffisant');
verifie('CLV : nettement positif', resumerClv(serie(40, i => 0.03 + (i % 5) * 0.01), { rnd: rndClv }).verdict, 'bat le marché');
verifie('CLV : nettement négatif', resumerClv(serie(40, i => -0.03 - (i % 5) * 0.01), { rnd: rndClv }).verdict, 'ne bat pas le marché');
verifie('CLV : centré sur zéro', resumerClv(serie(40, i => (i % 2 ? 0.08 : -0.08)), { rnd: rndClv }).verdict, 'non concluant');
const resumeClv = resumerClv(serie(40, i => (i < 30 ? 0.02 : -0.02)), { rnd: rndClv });
presque('CLV : moyenne', resumeClv.valeurMoyenne, (30 * 0.02 - 10 * 0.02) / 40, 1e-12);
presque('CLV : part au-dessus du prix juste', resumeClv.partPositive, 0.75, 1e-12);

// Une double chance « confirmée » ne peut venir que du bug du 1X2:DRAW.
verifie('cote fiable : 1X2 confirmé', coteFiable({ cote_confirmee: true, pari_code: '1X2:HOME' }), true);
verifie('cote fiable : double chance confirmée = bug', coteFiable({ cote_confirmee: true, pari_code: 'DC:12' }), false);
verifie('cote fiable : cote écrite par l\'IA', coteFiable({ cote_confirmee: false, pari_code: 'OU:OVER:2.5' }), false);

// ── Fichiers football-data.co.uk ──
verifie('fd.co.uk : saison d\'août', saisonDe('2026-08-15'), '2627');
verifie('fd.co.uk : saison d\'avril', saisonDe('2026-04-24'), '2526');
verifie('fd.co.uk : Serie A = Italie', fichierPour('Serie A', '2026-09-01')?.cle, '2627/I1');
verifie('fd.co.uk : Primera Division = Espagne', fichierPour('Primera Division', '2026-05-01')?.cle, '2526/SP1');
verifie('fd.co.uk : Brésil, fichier unique', fichierPour('Campeonato Brasileiro Série A', '2026-09-01')?.cle, 'BRA');
verifie('fd.co.uk : coupe d\'Europe non couverte', fichierPour('UEFA Champions League', '2026-09-01'), null);
verifie('fd.co.uk : titre The Odds API « EPL »', fichierPour('EPL', '2026-10-20')?.cle, '2627/E0');
verifie('fd.co.uk : titre The Odds API « League 1 » = League One', fichierPour('League 1', '2026-10-20')?.cle, '2627/E2');
verifie('fd.co.uk : titre The Odds API « La Liga - Spain »', fichierPour('La Liga - Spain', '2026-10-20')?.cle, '2627/SP1');
verifie('fd.co.uk : clé de sport prioritaire', fichierPour('Nom inconnu', '2026-10-20', 'soccer_efl_champ')?.cle, '2627/E1');
verifie('fd.co.uk : Série B brésilienne non couverte', fichierPour('Brazil Série B', '2026-10-20'), null);

const csv = 'Div,Date,Time,HomeTeam,AwayTeam,BFECH\nI1,20/09/2026,15:00,Frosinone,Como,2.1\nE1,"19/09/26",16:00,"Hull, City",Newcastle,3\n';
const lignesCsv = lireCsv(csv);
verifie('fd.co.uk : lignes lues', lignesCsv.length, 2);
verifie('fd.co.uk : guillemets respectés', lignesCsv[1].HomeTeam, 'Hull, City');
verifie('fd.co.uk : date à quatre chiffres', versRencontre(lignesCsv[0])?.date, '2026-09-20');
verifie('fd.co.uk : date à deux chiffres', versRencontre(lignesCsv[1])?.date, '2026-09-19');
verifie('fd.co.uk : fichier « autres ligues »', versRencontre({ Date: '20/09/2026', Home: 'Bahia', Away: 'Vasco' })?.home, 'Bahia');
verifie('fd.co.uk : date illisible', versRencontre({ Date: '2026-09-20', HomeTeam: 'A', AwayTeam: 'B' }), null);

verifie('équipe : surnom (Atleti)', memeEquipe('Atleti', 'Ath Madrid'), true);
verifie('équipe : année du club', memeEquipe('Como 1907', 'Como'), true);
verifie('équipe : préfixe juridique', memeEquipe('RC Lens', 'Lens'), true);
verifie('équipe : nom court', memeEquipe('Hull City', 'Hull'), true);
verifie('équipe : Frankfurt', memeEquipe('Frankfurt', 'Ein Frankfurt'), true);
verifie('équipe : AZ', memeEquipe('AZ', 'AZ Alkmaar'), true);
verifie('équipe : City n\'est pas United', memeEquipe('Man City', 'Man United'), false);
verifie('équipe : Inter n\'est pas Milan', memeEquipe('Inter', 'Milan'), false);

const journee = [
  { date: '2026-09-20', home: 'Frosinone', away: 'Como', ligne: {} },
  { date: '2026-09-20', home: 'Milan', away: 'Lecce', ligne: {} },
  { date: '2026-09-19', home: 'Roma', away: 'Inter', ligne: {} },
];
verifie('apparier : bon match', apparier({ date: '2026-09-20', equipe_a: 'Frosinone', equipe_b: 'Como 1907' }, journee)?.away, 'Como');
verifie('apparier : décalage d\'un jour toléré', apparier({ date: '2026-09-20', equipe_a: 'Roma', equipe_b: 'Inter' }, journee)?.home, 'Roma');
verifie('apparier : une seule équipe ne suffit pas', apparier({ date: '2026-09-20', equipe_a: 'Milan', equipe_b: 'Juventus' }, journee), null);
verifie('apparier : domicile et extérieur non inversés', apparier({ date: '2026-09-20', equipe_a: 'Como', equipe_b: 'Frosinone' }, journee), null);
verifie('apparier : trop loin dans le temps', apparier({ date: '2026-09-25', equipe_a: 'Frosinone', equipe_b: 'Como' }, journee), null);

// ══════════════════════════════════════════════
// Le modèle face au marché (historique football-data.co.uk)
// ══════════════════════════════════════════════
const ligneM = {
  AvgH: '2.00', AvgD: '3.50', AvgA: '4.00', MaxH: '2.20', MaxD: '3.70', MaxA: '4.40',
  'Max>2.5': '2.10', 'Max<2.5': '1.95',
  PSCH: '1.90', PSCD: '3.60', PSCA: '4.50', 'PC>2.5': '1.95', 'PC<2.5': '1.95',
  BFECH: '2.00', BFECD: '3.50', BFECA: '4.00',
};
presque('marché : avant-match dévigorisé', probasJustes(ligneM, AVANT_MATCH.moyenne).x12['1'], 0.482759, 1e-6);
verifie('marché : Pinnacle prioritaire à la clôture', clotureJuste(ligneM).refX12, 'Pinnacle');
presque('marché : over à la clôture (1,95 / 1,95)', clotureJuste(ligneM).ou.over, 0.5, 1e-12);
verifie('marché : clôture absente', clotureJuste({}).x12, null);

const noteeM = (probas, issue, overProba, overReel) => ({
  date: '2026-09-20', competition: 'E0', probas, issue,
  over: { proba: overProba, reel: overReel }, extra: { ligne: ligneM },
});
const llM = comparerLogLoss([noteeM({ '1': 0.5, 'X': 0.25, '2': 0.25 }, '1', 0.5, true)]);
presque('marché : log-loss du modèle', llM.modele, -Math.log(0.5), 1e-12);
presque('marché : log-loss avant-match', llM.avantMatch, -Math.log(0.482759), 1e-6);
verifie('marché : sans cotes, rencontre exclue de la comparaison', comparerLogLoss([{ probas: { '1': 0.5 }, issue: '1', extra: {} }]).n, 0);

// Modèle à 60 % sur le domicile, meilleure cote 2,20 : espérance +32 % → pari.
// Clôture Pinnacle 1,90 / 3,60 / 4,50 : P juste = 0,526316 / 1,026316... calculée ci-dessous.
const pariM = parisDuModele([noteeM({ '1': 0.6, 'X': 0.2, '2': 0.2 }, '1', 0.4, false)], { seuilEdge: 0.05 });
const dom = pariM.find(p => p.issue === '1');
verifie('marché : value prise sur le domicile', dom?.cote, 2.20);
verifie('marché : pari gagné', dom?.gain, 1.2000000000000002);
const sommeP = 1 / 1.9 + 1 / 3.6 + 1 / 4.5;
presque('marché : CLV face à la clôture Pinnacle', dom?.clv, 2.20 * ((1 / 1.9) / sommeP) - 1, 1e-9);
verifie('marché : under pris quand le modèle sous-estime l\'over', pariM.some(p => p.issue === 'under'), true);
verifie('marché : pas de pari sans value', parisDuModele([noteeM({ '1': 0.45, 'X': 0.27, '2': 0.22 }, '1', 0.5, true)], { seuilEdge: 0.05 }).filter(p => p.marche === '1X2').length, 0);
verifie('marché : cote au-delà du plafond ignorée', parisDuModele([noteeM({ '1': 0.1, 'X': 0.1, '2': 0.8 }, '2', 0.5, true)], { seuilEdge: 0.05, coteMax: 4 }).some(p => p.issue === '2'), false);
verifie('marché : sous 100 paris, pas de verdict', bilanParis(pariM, { rnd: mulberry32(3) }).verdict, 'insuffisant');

// Un modèle identique au marché n'apporte rien : le poids retenu est nul.
const commeMarche = Array.from({ length: 40 }, (_, i) => noteeM(probasJustes(ligneM, AVANT_MATCH.moyenne).x12, i % 3 === 0 ? 'X' : '1', 0.5, true));
verifie('apport : modèle identique au marché, poids nul', apportAuMarche(commeMarche).poidsRetenu, 0);
// Un modèle qui connaît l'issue apporte forcément : le poids retenu est positif.
const devin = Array.from({ length: 40 }, (_, i) => {
  const issue = i % 3 === 0 ? 'X' : '1';
  return noteeM({ '1': issue === '1' ? 0.9 : 0.05, 'X': issue === 'X' ? 0.9 : 0.05, '2': 0.05 }, issue, 0.5, true);
});
verifie('apport : modèle informatif, poids positif', apportAuMarche(devin).poidsRetenu > 0, true);
verifie('apport : gain mesuré sur la moitié de vérification', apportAuMarche(devin).gainValidation > 0, true);

// Méthode de la puissance : somme à 1, et charge plus la marge sur l'outsider.
const pp = probasPuissance([1.50, 4.00, 7.00]);
presque('puissance : somme à 1', pp[0] + pp[1] + pp[2], 1, 1e-9);
const prop = [1 / 1.5, 1 / 4, 1 / 7].map((x, _, t) => x / (1 / 1.5 + 1 / 4 + 1 / 7));
vrai('puissance : outsider moins probable qu\'en proportionnel', pp[2] < prop[2]);
vrai('puissance : favori plus probable qu\'en proportionnel', pp[0] > prop[0]);
verifie('puissance : cote invalide refusée', probasPuissance([1.0, 2.0]), null);
presque('puissance : marché sans marge inchangé', probasPuissance([2, 2])[0], 0.5, 1e-12);

// Méthode de Shin (02/12) : biais favori-outsider.
const ps = probasShin([1.50, 4.20, 7.00]);
presque('shin : somme 1', ps[0] + ps[1] + ps[2], 1, 1e-9);
verifie('shin : favori plus probable qu\'en proportionnel', ps[0] > (1 / 1.5) / (1 / 1.5 + 1 / 4.2 + 1 / 7), true);
verifie('shin : outsider moins probable qu\'en proportionnel', ps[2] < (1 / 7) / (1 / 1.5 + 1 / 4.2 + 1 / 7), true);
presque('shin : deux issues, somme 1', probasShin([1.9, 1.95]).reduce((a, b) => a + b, 0), 1, 1e-9);
verifie('shin : cote invalide refusée', probasShin([1.0, 2.0]), null);
presque('shin : marché sans marge inchangé', probasShin([2, 2])[0], 0.5, 1e-12);
verifie('shin : branchée dans probasJustes', Math.abs(probasJustes({ AvgH: '1.5', AvgD: '4.2', AvgA: '7' }, AVANT_MATCH.moyenne, 'shin').x12['1'] - ps[0]) < 1e-12, true);

// Value de marché : meilleure cote 2,20 contre prix juste du consensus
// 1 / 0,482759 = 2,0714 → espérance +6,2 % : pari. Le nul (3,70 contre
// 3,625) n'atteint pas 3 %.
const vm = parisValeurMarche([{ joue_le: '2026-09-20T15:00:00Z', competition: 'E0', buts_dom: 2, buts_ext: 0, extra: { ligne: ligneM } }], { seuilEdge: 0.03 });
verifie('value de marché : domicile retenu', vm.some(p => p.issue === '1' && p.cote === 2.20 && p.gagne), true);
verifie('value de marché : nul sous le seuil', vm.some(p => p.issue === 'X'), false);
verifie('value de marché : sans ligne, aucun pari', parisValeurMarche([{ buts_dom: 1, buts_ext: 0 }]).length, 0);

verifie('historique : pays commun E0 / E1', paysDe('E1'), 'E');
const rM = versRencontreModele({ date: '2026-09-20', home: 'Fulham', away: 'Man United', ligne: { FTHG: '1', FTAG: '2', Time: '16:30' } }, 'E0');
verifie('historique : rencontre convertie', [rM.joue_le, rM.equipe_dom_id, rM.buts_ext].join('|'), '2026-09-20T16:30:00Z|uk:E:Fulham|2');
verifie('historique : match non joué écarté', versRencontreModele({ date: '2026-10-04', home: 'A', away: 'B', ligne: { FTHG: '', FTAG: '' } }, 'E0'), null);
verifie('historique : fichier « autres ligues » (HG/AG)', versRencontreModele({ date: '2026-09-20', home: 'A', away: 'B', ligne: { HG: '0', AG: '0' } }, 'BRA')?.buts_dom, 0);

// ══════════════════════════════════════════════
console.log(`\nprono/test-unit.js — ${ok} contrôle(s) passé(s), ${ko} en échec`);
if (ko) {
  console.error('\nÉchecs :');
  for (const e of echecs) console.error(`  ✗ ${e}`);
  process.exit(1);
}
console.log('✅ Moteur statistique conforme.');
