// ══════════════════════════════════════════════
// victor/test-unit.js — Tests de la logique de scoring
//
// Usage : npm test              (rapide, hors ligne)
//         npm run test:live     (+ vérifie les sources de données)
//
// Pourquoi ce fichier existe : evalPronostic() décide seule si un
// pronostic est gagné ou perdu. C'est elle qui produit le taux de
// réussite dont dépend la décision de monétiser. Une régression ici
// est invisible en production et fausse deux mois de tracking.
//
// Bug historique couvert : "Portugal -2.5" (handicap) était évalué
// comme "Under 2.5 buts" — tous les handicaps étaient inversés.
// ══════════════════════════════════════════════

import 'dotenv/config'; // doit précéder tout import qui lit process.env
import {
  evalPronostic, evalValueBet, matchFixture, repairTruncatedJSON, extractJSON,
  estNotable, validerEvent, normalizeTeam,
} from './core.js';
import {
  heureParis, estHoraireProvisoire, formatFixturesForPrompt,
  aDesDonnees, couvertureContexte, lireStandingsApiFootball,
  getContexteApiFootball, MAX_LIGUES_SECOURS,
} from './sources.js';
import { cacheLire, cacheEcrire, cacheVider } from './odds.js';

let ok = 0, ko = 0;
const echecs = [];

function verifie(libelle, obtenu, attendu) {
  if (obtenu === attendu) {
    ok++;
  } else {
    ko++;
    echecs.push(`${libelle} — attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`);
  }
}

// ══════════════════════════════════════════════
// 1. evalPronostic — [pronostic, butsDom, butsExt, attendu]
// ══════════════════════════════════════════════
const DOM = 'Portugal', EXT = 'Luxembourg';

const casEval = [
  // ── Handicap : le bug historique ──
  ['Portugal -2.5',             4, 0, true ],  // gagne par 4 > 2.5
  ['Portugal -2.5',             3, 0, true ],  // gagne par 3 > 2.5
  ['Portugal -2.5',             2, 0, false],  // gagne par 2 < 2.5
  ['Portugal -2.5',             0, 1, false],  // perd
  ['Handicap -1',               2, 0, true ],
  ['Handicap -1',               1, 0, false],  // 1-1=0, non gagnant
  ['Luxembourg +2.5',           2, 0, true ],  // perd par 2 < 2.5 → couvert
  ['Luxembourg +2.5',           4, 0, false],  // perd par 4 > 2.5
  ['Luxembourg +1',             1, 1, true ],

  // ── Over / Under ──
  ['Over 2.5 buts',             2, 1, true ],
  ['Over 2.5 buts',             1, 1, false],
  ['Under 2.5 buts',            1, 0, true ],
  ['Under 2.5 buts',            2, 2, false],
  ['Plus de 1.5 buts',          1, 1, true ],
  ['Moins de 3.5 buts',         2, 1, true ],
  ['Over 0.5 buts',             0, 0, false],

  // ── 1N2 ──
  ['Victoire Portugal',         1, 0, true ],
  ['Victoire Portugal',         0, 1, false],
  ['Victoire Portugal',         1, 1, false],
  ['Victoire Luxembourg',       0, 1, true ],
  ['Victoire domicile',         2, 1, true ],
  ['Victoire extérieur',        1, 2, true ],
  ['Match nul',                 1, 1, true ],
  ['Match nul',                 2, 1, false],

  // ── BTTS ──
  ['BTTS',                      1, 1, true ],
  ['BTTS',                      2, 0, false],
  ['Les deux équipes marquent', 1, 2, true ],

  // ── Non géré → null (part en arbitrage IA, jamais deviné) ──
  ['Mi-temps/fin de match 1/X', 1, 1, null ],
  ['Score exact 2-1',           2, 1, null ],
  ['',                          1, 1, null ],
];

for (const [prono, hg, ag, attendu] of casEval) {
  verifie(`evalPronostic("${prono}", ${hg}-${ag})`, evalPronostic(prono, hg, ag, DOM, EXT), attendu);
}

// ══════════════════════════════════════════════
// 2. evalValueBet — "aucun" et null ne sont pas des paris
// ══════════════════════════════════════════════
verifie('evalValueBet("aucun")',  evalValueBet('aucun', 1, 0, DOM, EXT), null);
verifie('evalValueBet("Aucun")',  evalValueBet('Aucun', 1, 0, DOM, EXT), null);
verifie('evalValueBet(null)',     evalValueBet(null,    1, 0, DOM, EXT), null);
verifie('evalValueBet("BTTS")',   evalValueBet('BTTS',  1, 1, DOM, EXT), true);

// ══════════════════════════════════════════════
// 3. matchFixture — appariement flou pronostic ↔ source
// ══════════════════════════════════════════════
const fixtures = [
  { home: 'Portugal',      away: 'Luxembourg',  status: 'FT', homeGoals: 4, awayGoals: 0, source: 'football-data' },
  { home: 'United States', away: 'South Korea', status: 'FT', homeGoals: 1, awayGoals: 1, source: 'thesportsdb' },
  { home: 'Manchester City', away: 'Arsenal',   status: 'FT', homeGoals: 2, awayGoals: 2, source: 'football-data' },
];

verifie('matchFixture exact',           matchFixture('Portugal vs Luxembourg', fixtures)?.home, 'Portugal');
verifie('matchFixture inversé',         matchFixture('Luxembourg vs Portugal', fixtures)?.home, 'Portugal');
verifie('matchFixture alias USA',       matchFixture('USA vs Korea Republic', fixtures)?.home, 'United States');
verifie('matchFixture introuvable',     matchFixture('Real Madrid vs Barcelona', fixtures), null);
verifie('matchFixture format invalide', matchFixture('Portugal', fixtures), null);
// England ≠ Manchester : ne doit PAS matcher par sous-chaîne
verifie('matchFixture faux positif',    matchFixture('England vs Arsenal', fixtures), null);

// ══════════════════════════════════════════════
// 4. repairTruncatedJSON — réponses IA coupées en plein vol
// ══════════════════════════════════════════════
function repare(txt) {
  try { return JSON.parse(repairTruncatedJSON(txt)); } catch { return null; }
}

// Coupé au milieu d'une chaîne : le dernier event est sacrifié
const t1 = repare('{"date":"2026-08-03","events":[{"match":"A vs B","pronostic_principal":"Victoire A"},{"match":"C vs D","analyse":"le match sera dispu');
verifie('tronqué en pleine chaîne', t1?.events?.length, 1);
verifie('tronqué — 1er event intact', t1?.events?.[0]?.match, 'A vs B');

// Coupé juste après un objet complet
const t2 = repare('{"events":[{"match":"A vs B"},{"match":"C vs D"}');
verifie('tronqué après objet', t2?.events?.length, 2);

// Coupé sur une clé sans valeur
const t3 = repare('{"events":[{"match":"A vs B"}],"verdict_journee":');
verifie('tronqué sur clé nue', t3?.events?.length, 1);

// JSON déjà valide : doit rester intact
const t4 = repare('{"events":[{"match":"A vs B"}],"verdict_journee":"ok"}');
verifie('JSON complet préservé', t4?.verdict_journee, 'ok');

// ══════════════════════════════════════════════
// 4 bis. extractJSON — enveloppe des moteurs + réponses coupées
// ══════════════════════════════════════════════
// Régression du 16/08 : Gemini a épuisé son plafond de tokens en
// réflexion et rendu un JSON coupé AVANT sa première accolade fermante.
// extractJSON levait « Aucun JSON trouvé » sans jamais atteindre sa
// propre réparation — trois tentatives perdues, zéro pronostic du jour.
const enveloppe = (txt) => ({ source: 'gemini', data: { candidates: [{ content: { parts: [{ text: txt }] } }] } });

const e1 = extractJSON(enveloppe('{"date":"2026-08-16","events":[{"match":"A vs B","pari_code":"1X2:HOME"},{"match":"C vs D","contexte":"deux équipes ayant perdu leur pre'));
verifie('coupé avant toute accolade fermante', e1?.events?.length, 1);
verifie('coupé — event exploitable', e1?.events?.[0]?.pari_code, '1X2:HOME');

// Coupé sans la moindre accolade fermante ET sans event complet :
// il n'y a rien à sauver, mais ça doit lever proprement, pas boucler.
let leve = false;
try { extractJSON(enveloppe('{"date":"2026-08-16","events":[{"match":"A vs')); } catch { leve = true; }
verifie('coupé trop tôt → erreur propre', leve, true);

// Réponse complète : le chemin nominal ne doit pas régresser
const e2 = extractJSON(enveloppe('```json\n{"events":[{"match":"A vs B"}],"verdict_journee":"ok"}\n```'));
verifie('markdown + JSON complet', e2?.verdict_journee, 'ok');

// Réponse vraiment vide : toujours refusée
let vide = false;
try { extractJSON(enveloppe('désolé, je ne peux pas répondre')); } catch { vide = true; }
verifie('réponse sans JSON refusée', vide, true);

// ══════════════════════════════════════════════
// 5. Portillon de validation — ce qui entre en base
//
// Régression couverte : le 03/08/2026 la production a inséré 5 lignes
// "NO BET" / vides. Impossibles à noter, elles auraient dilué le taux
// de réussite sans jamais le faire bouger.
// ══════════════════════════════════════════════
// Depuis la migration 011, un event valide porte un pari_code.
const evBase = { match: 'Portugal vs Luxembourg', equipe_a: 'Portugal', equipe_b: 'Luxembourg',
                 cote_estimee: 1.8, pari_code: '1X2:HOME' };
const ev = (extra) => ({ ...evBase, ...extra });

// estNotable — avec un code valide, le libellé n'a plus d'importance
verifie('notable — code valide suffit', estNotable(ev({ pronostic_principal: 'peu importe' })), true);
verifie('notable — code de handicap',   estNotable(ev({ pari_code: 'AH:HOME:-2.5' })),          true);

// Sans code : repli sur l'ancienne analyse du libellé (pronostics d'avant la 011)
const sansCode = (extra) => { const e = ev(extra); delete e.pari_code; return e; };
verifie('legacy notable — victoire',    estNotable(sansCode({ pronostic_principal: 'Victoire Portugal' })), true);
verifie('legacy notable — over',        estNotable(sansCode({ pronostic_principal: 'Over 2.5 buts' })),     true);
verifie('legacy non notable — NO BET',  estNotable(sansCode({ pronostic_principal: 'NO BET' })),            false);
verifie('legacy non notable — vide',    estNotable(sansCode({ pronostic_principal: '' })),                  false);
verifie('legacy non notable — exotique',estNotable(sansCode({ pronostic_principal: 'Score exact 2-1' })),   false);
verifie('code invalide non notable',    estNotable(ev({ pari_code: 'DC:99', pronostic_principal: 'Score exact 2-1' })), false);

// validerEvent : 0 motif = publiable
const cles = new Set(['portugal|luxembourg']);
verifie('valide — cas nominal',
  validerEvent(ev({ pronostic_principal: 'Victoire Portugal' }), cles).length, 0);
// Sans code exploitable, le pari est rejeté quel que soit son libellé —
// c'est la garantie qui remplace les correctifs par expressions régulières.
// On vérifie le REJET, pas le nombre de motifs : plusieurs peuvent
// s'appliquer en même temps, et compter les raisons rend le test fragile.
verifie('rejet — NO BET sans code',
  validerEvent(sansCode({ pronostic_principal: 'NO BET' }), cles).length > 0, true);
verifie('rejet — pronostic vide sans code',
  validerEvent(sansCode({ pronostic_principal: '' }), cles).length > 0, true);
verifie('rejet — code invalide',
  validerEvent(ev({ pari_code: 'SCORE:2-1' }), cles).length > 0, true);
verifie('rejet — cote implausible',
  validerEvent(ev({ pronostic_principal: 'Victoire Portugal', cote_estimee: 0.4 }), cles).length, 1);
verifie('rejet — cote absurde',
  validerEvent(ev({ pronostic_principal: 'Victoire Portugal', cote_estimee: 120 }), cles).length, 1);
// Match cohérent en lui-même, mais absent des sources → inventé
const evInvente = { match: 'Real Madrid vs Barcelona', equipe_a: 'Real Madrid', equipe_b: 'Barcelona',
                    cote_estimee: 2.1, pronostic_principal: 'Victoire Real Madrid', pari_code: '1X2:HOME' };
verifie('rejet — match inventé', validerEvent(evInvente, cles).length, 1);
verifie('rejet — équipes manquantes',
  validerEvent({ pronostic_principal: 'Victoire Portugal' }, cles).length > 0, true);
// Sans liste de référence, on ne contrôle pas l'existence du match
verifie('sans sources — pas de contrôle d\'existence',
  validerEvent(evInvente, null).length, 0);

// Rejeu de la sortie de production du 03/08/2026 : les 5 lignes réellement
// insérées (4 "NO BET" + 1 vide) doivent toutes être rejetées.
const matchsDuJour = [
  ['Philadelphia Phillies', 'Washington Nationals'],
  ['Platense', 'Talleres de Córdoba'],
  ['Atlanta Dream', 'Las Vegas Aces'],
];
// ⚠️ Les clés DOIVENT être construites avec le normalizeTeam de core.js —
// celui de sources.js retire « de » et produirait un faux « match inventé ».
const clesJour = new Set(matchsDuJour.map(([a, b]) => `${normalizeTeam(a)}|${normalizeTeam(b)}`));

verifie('prod 03/08 — pronostic vide rejeté',
  validerEvent({ match: 'Philadelphia Phillies vs Washington Nationals', equipe_a: 'Philadelphia Phillies',
                 equipe_b: 'Washington Nationals', pronostic_principal: '' }, clesJour).length > 0, true);
verifie('prod 03/08 — NO BET rejeté',
  validerEvent({ match: 'Atlanta Dream vs Las Vegas Aces', equipe_a: 'Atlanta Dream',
                 equipe_b: 'Las Vegas Aces', pronostic_principal: 'NO BET' }, clesJour).length > 0, true);
// Accents + particule : ne doit PAS être pris pour un match inventé
verifie('accents et particules — pas de faux positif',
  validerEvent({ match: 'Platense vs Talleres de Córdoba', equipe_a: 'Platense',
                 equipe_b: 'Talleres de Córdoba', pronostic_principal: 'Victoire Platense',
                 pari_code: '1X2:HOME', cote_estimee: 2.0 }, clesJour).length, 0);

// ══════════════════════════════════════════════
// 6. Value bet — calculée, plus déclarée par le LLM
// ══════════════════════════════════════════════
const { calculerValue, probaImplicite, cleMarche, evaluerValue } = await import('./odds.js');

// value = p × cote − 1
verifie('value positive',        calculerValue(0.60, 2.00), 0.20);
verifie('value nulle',           calculerValue(0.50, 2.00), 0);
verifie('value négative',        calculerValue(0.40, 2.00), -0.20);
verifie('value proba invalide',  calculerValue(1.5, 2.00),  null);
verifie('value cote invalide',   calculerValue(0.60, 0.5),  null);
verifie('value non numérique',   calculerValue('abc', 2),   null);

verifie('proba implicite 2.00',  probaImplicite(2.00), 0.5);
verifie('proba implicite 1.25',  probaImplicite(1.25), 0.8);

// Association pronostic -> marché coté
verifie('marché victoire dom.',  cleMarche('Victoire Palmeiras', 'Palmeiras', 'Santos'), '1X2:HOME');
verifie('marché victoire ext.',  cleMarche('Victoire Santos', 'Palmeiras', 'Santos'),    '1X2:AWAY');
verifie('marché nul',            cleMarche('Match nul', 'Palmeiras', 'Santos'),          '1X2:DRAW');
verifie('marché over 2.5',       cleMarche('Over 2.5 buts', 'Palmeiras', 'Santos'),      'OU:OVER:2.5');
verifie('marché under 3.5',      cleMarche('Under 3.5 buts', 'Palmeiras', 'Santos'),     'OU:UNDER:3.5');
// Prudence assumée : pas de cote h2h pour ces marchés -> null plutôt qu'un mauvais rapprochement
verifie('marché double chance non associé', cleMarche('Double chance : Santos ou nul', 'Palmeiras', 'Santos'), null);
verifie('marché handicap non associé',      cleMarche('Palmeiras -1.5', 'Palmeiras', 'Santos'),                null);

// Bout en bout : un pari sous-coté doit ressortir avec une value négative
const cotesMatch = { marches: { '1X2:HOME': 1.40, '1X2:DRAW': 4.20, 'OU:OVER:2.5': 1.90 }, bookmakers: 7 };
const evBon = { pronostic_principal: 'Victoire Palmeiras', equipe_a: 'Palmeiras', equipe_b: 'Santos', probabilite: 0.80 };
const evMauvais = { ...evBon, probabilite: 0.60 };
verifie('value bet retenu',   evaluerValue(evBon, cotesMatch).value > 0, true);
verifie('cote réelle reprise', evaluerValue(evBon, cotesMatch).cote, 1.40);
verifie('value bet rejeté',   evaluerValue(evMauvais, cotesMatch).value < 0, true);
verifie('sans cote -> null',  evaluerValue({ ...evBon, pronostic_principal: 'BTTS' }, cotesMatch), null);

// ── Régression du 02/10 : « Pas de match nul » recevait la cote du NUL ──
// libelleCode('DC:12') vaut « Pas de match nul » ; cleMarche y lisait « nul ».
// Sept doubles chances publiées à 3,01–3,80 au lieu d'environ 1,35.
verifie('« Pas de match nul » n\'est pas un nul',  cleMarche('Pas de match nul', 'Palmeiras', 'Santos'), null);
verifie('« Pas de nul » n\'est pas un nul',        cleMarche('Pas de nul', 'Palmeiras', 'Santos'), null);
verifie('« No draw » n\'est pas un nul',           cleMarche('No draw', 'Palmeiras', 'Santos'), null);
verifie('« Match nul » reste un nul',              cleMarche('Match nul', 'Palmeiras', 'Santos'), '1X2:DRAW');
const evDc12 = { pari_code: 'DC:12', pronostic_principal: 'Pas de match nul',
                 equipe_a: 'Palmeiras', equipe_b: 'Santos', probabilite: 0.75 };
verifie('DC:12 non coté → aucune cote (rejet en amont)', evaluerValue(evDc12, cotesMatch), null);
// Le code fait foi même quand le libellé dit autre chose.
const evCodeContreLibelle = { pari_code: 'OU:OVER:2.5', pronostic_principal: 'Victoire Palmeiras',
                              equipe_a: 'Palmeiras', equipe_b: 'Santos', probabilite: 0.60 };
verifie('le code de pari fait foi sur le libellé', evaluerValue(evCodeContreLibelle, cotesMatch)?.cote, 1.90);
verifie('code coté : cote du bon marché', evaluerValue({ ...evBon, pari_code: '1X2:HOME' }, cotesMatch)?.cote, 1.40);
verifie('code non coté par le marché → null', evaluerValue({ ...evBon, pari_code: '1X2:AWAY' }, cotesMatch), null);
// Sans code (anciens formats), le libellé reste lu.
verifie('sans code, le libellé sert encore', evaluerValue(evBon, cotesMatch)?.cote, 1.40);

// ══════════════════════════════════════════════
// 5 bis. VOCABULAIRE FERMÉ — la fin des regex sur les paris
//
// Trois faux résultats en dix jours, tous dus à l'interprétation d'un
// libellé en texte libre. Un pari est désormais un CODE, évalué par une
// fonction pure. Ces tests rejouent les trois incidents réels.
// ══════════════════════════════════════════════
const { evaluerCode, codeValide, libelleCode, codeDepuisTexte } = await import('./paris.js');

// Les trois bugs historiques, exprimés en codes
verifie('DC:12 sur un nul (bug du 12/08)',    evaluerCode('DC:12', 1, 1), false);
verifie('DC:12 sur une victoire',             evaluerCode('DC:12', 2, 0), true);
verifie('AH:HOME:-2.5 gagne par 4 (03/08)',   evaluerCode('AH:HOME:-2.5', 4, 0), true);
verifie('AH:HOME:-2.5 gagne par 2',           evaluerCode('AH:HOME:-2.5', 2, 0), false);
verifie('DC:X2 sur victoire ext (05/08)',     evaluerCode('DC:X2', 0, 1), true);
verifie('DC:X2 sur victoire dom',             evaluerCode('DC:X2', 2, 0), false);

// Familles restantes
verifie('1X2:HOME',        evaluerCode('1X2:HOME', 2, 0), true);
verifie('1X2:DRAW',        evaluerCode('1X2:DRAW', 1, 1), true);
verifie('OU:UNDER:2.5',    evaluerCode('OU:UNDER:2.5', 1, 1), true);
verifie('BTTS:NO sur 2-0', evaluerCode('BTTS:NO', 2, 0), true);
verifie('TT:AWAY:OVER:0.5 ext marque', evaluerCode('TT:AWAY:OVER:0.5', 0, 1), true);
verifie('TT:AWAY:OVER:0.5 ext muet',   evaluerCode('TT:AWAY:OVER:0.5', 3, 0), false);

// Un code inconnu est REJETÉ, jamais deviné
verifie('code inconnu rejeté',   evaluerCode('DC:99', 1, 1), null);
verifie('famille inconnue',      evaluerCode('SCORE:2-1', 2, 1), null);
verifie('code vide',             evaluerCode('', 1, 1), null);
verifie('codeValide insensible à la casse', codeValide('dc:12'), true);

// Libellé dérivé du code, jamais l'inverse
verifie('libellé DC:12',    libelleCode('DC:12', 'Palmeiras', 'Cerro'), 'Pas de match nul');
verifie('libellé 1X2:AWAY', libelleCode('1X2:AWAY', 'PSV', 'Sittard'), 'Victoire Sittard');

// Traduction de secours — pièges relevés sur l'historique réel
verifie('texte « Sunderland ou Nul »',  codeDepuisTexte('Sunderland ou Nul', 'Sunderland', 'Forest'), 'DC:1X');
verifie('texte « Pas de match nul »',   codeDepuisTexte('Pas de match nul', 'A', 'B'), 'DC:12');
verifie('texte « Portugal -2.5 »',      codeDepuisTexte('Portugal -2.5', 'Portugal', 'Luxembourg'), 'AH:HOME:-2.5');
verifie('texte team total',             codeDepuisTexte('Braga marque (Team Total Over 0.5)', 'Braga', 'Fribourg'), 'TT:HOME:OVER:0.5');
verifie('pari combiné refusé',          codeDepuisTexte('Lille gagne et Over 1.5 buts', 'Lille', 'Le Havre'), null);
verifie('libellé inconnu refusé',       codeDepuisTexte('Score exact 2-1', 'A', 'B'), null);

// ══════════════════════════════════════════════
// 6 bis. NÉGATION — la classe de bug la plus coûteuse
//
// Régression réelle du 12/08/2026 : Victor publie « Pas de match nul
// (Double chance 12) » sur Palmeiras – Cerro Porteño. Le match finit 1-1,
// donc NUL, donc le pari est PERDU. evalPronostic voyait le mot « nul »,
// déclenchait la branche du match nul et répondait GAGNÉ.
// Un taux de réussite affiché à 100% sur un pari perdu.
// ══════════════════════════════════════════════
const PAL = 'Palmeiras', CER = 'Cerro Porteño';

verifie('négation — pas de nul, match nul',       evalPronostic('Pas de match nul (Double chance 12)', 1, 1, PAL, CER), false);
verifie('négation — pas de nul, victoire dom',    evalPronostic('Pas de match nul (Double chance 12)', 2, 0, PAL, CER), true);
verifie('négation — pas de nul, victoire ext',    evalPronostic('Pas de match nul (Double chance 12)', 0, 3, PAL, CER), true);
verifie('négation — formulation courte',          evalPronostic('Pas de match nul', 1, 1, PAL, CER),                    false);
verifie('négation — double chance : pas de nul',  evalPronostic('Double chance : pas de nul', 1, 1, PAL, CER),          false);
verifie('sans négation — match nul reste correct',evalPronostic('Match nul', 1, 1, PAL, CER),                           true);
verifie('sans négation — match nul, non nul',     evalPronostic('Match nul', 2, 1, PAL, CER),                           false);
verifie('négation — BTTS Non sur 1-1',            evalPronostic('BTTS Non', 1, 1, PAL, CER),                            false);
verifie('négation — BTTS Non sur 1-0',            evalPronostic('BTTS Non', 1, 0, PAL, CER),                            true);

// Codes de double chance
verifie('double chance 1X — victoire dom',  evalPronostic('Double chance 1X', 2, 0, PAL, CER), true);
verifie('double chance 1X — nul',           evalPronostic('Double chance 1X', 1, 1, PAL, CER), true);
verifie('double chance 1X — défaite dom',   evalPronostic('Double chance 1X', 0, 2, PAL, CER), false);
verifie('double chance X2 — nul',           evalPronostic('Double chance X2', 1, 1, PAL, CER), true);
verifie('double chance X2 — victoire dom',  evalPronostic('Double chance X2', 2, 0, PAL, CER), false);
verifie('double chance 12 — nul',           evalPronostic('Double chance 12', 1, 1, PAL, CER), false);
verifie('double chance 12 — victoire',      evalPronostic('Double chance 12', 2, 1, PAL, CER), true);
// Par nom d'équipe
verifie('double chance équipe dom — nul',   evalPronostic('Double chance : Palmeiras ou nul', 1, 1, PAL, CER), true);
verifie('double chance équipe dom — perdu', evalPronostic('Double chance : Palmeiras ou nul', 0, 2, PAL, CER), false);

// ══════════════════════════════════════════════
// 7. Fenêtre de rattrapage — décalage de date
//
// Régression couverte : le 03/08/2026, 4 pronostics sur 5 n'ont jamais été
// notés parce que checkResults ne regardait que CURRENT_DATE à 23h30, alors
// que les matchs WNBA/MLB commençaient à 01h00 heure de Paris.
// ══════════════════════════════════════════════
const { decalerJour } = await import('./core.js');

verifie('lendemain simple',        decalerJour('2026-08-03', 1),  '2026-08-04');
verifie('veille simple',           decalerJour('2026-08-03', -1), '2026-08-02');
verifie('passage de mois',         decalerJour('2026-08-31', 1),  '2026-09-01');
verifie('passage d\'année',        decalerJour('2026-12-31', 1),  '2027-01-01');
verifie('fin de mois court',       decalerJour('2026-03-01', -1), '2026-02-28');
verifie('recul de 3 jours',        decalerJour('2026-08-03', -3), '2026-07-31');
// Midi UTC en pivot : garantit qu'aucun fuseau ne fait basculer le jour
verifie('stable, aller-retour',    decalerJour(decalerJour('2026-08-03', 1), -1), '2026-08-03');

// ══════════════════════════════════════════════
// 8. Sources de données (uniquement avec --live)
// ══════════════════════════════════════════════
if (process.argv.includes('--live')) {
  console.log('\n🌐 Vérification des sources de données...\n');
  const { getFixturesOfDay, getResultsOfDay, normalizeTeam } = await import('./sources.js');

  verifie('normalizeTeam accents',  normalizeTeam('Grêmio'), 'gremio');
  verifie('normalizeTeam suffixes', normalizeTeam('Manchester United FC'), 'manchester united');

  const hier  = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);

  const duJour = await getFixturesOfDay(today);
  console.log(`   Matchs du jour        : ${duJour.length}`);
  const resultats = await getResultsOfDay(hier);
  console.log(`   Résultats d'hier      : ${resultats.length}`);

  // Un résultat doit toujours porter un score exploitable
  const incoherents = resultats.filter(f => f.homeGoals === null || f.awayGoals === null);
  verifie('résultats tous scorés', incoherents.length, 0);
}

// ══════════════════════════════════════════════
// Verdict

// ══════════════════════════════════════════════
// Fenêtre jouable — un pronostic sur un match commencé n'en est pas un
// ══════════════════════════════════════════════
//
// Régression des 21 et 23/08 : 4 pronostics sur 16 ont été publiés APRÈS
// le coup d'envoi. Le filtre ne testait que le statut déclaré par le
// fournisseur, toujours en retard. Corinthians vs Rosario, débuté à
// 02:30, est parti à 07:02 ; Go Ahead vs Den Haag, débuté à 12:15, à
// 13:01. Pour un abonné, recevoir un pari sur un match déjà joué est
// indéfendable — c'est le défaut le plus coûteux qu'on ait eu.

// ── estHoraireProvisoire : minuit UTC pile = match non programmé ──
verifie('minuit UTC = provisoire',      estHoraireProvisoire('2026-08-22T00:00:00Z'), true);
verifie('heure réelle = définitive',    estHoraireProvisoire('2026-08-22T18:00:00Z'), false);
verifie('horodatage absent = provisoire', estHoraireProvisoire(null), true);
verifie('horodatage illisible = provisoire', estHoraireProvisoire('pas une date'), true);
// Un match à 02:00 Paris (00:00 UTC en hiver) reste suspect, mais un
// match à 00:30 UTC est un vrai coup d'envoi : seul minuit PILE compte.
verifie('00:30 UTC = définitive',       estHoraireProvisoire('2026-08-22T00:30:00Z'), false);

// ── heureParis : l'affichage dérive de l'horodatage, jamais saisi à part ──
verifie('18:00 UTC → 20:00 Paris (été)', heureParis('2026-08-22T18:00:00Z'), '20:00');
verifie('00:00 UTC → 02:00 Paris (été)', heureParis('2026-08-22T00:00:00Z'), '02:00');
verifie('horodatage absent → vide',      heureParis(null), '');
verifie('horodatage illisible → vide',   heureParis('n importe quoi'), '');

// ── Le filtre lui-même, reproduit à l'identique ──
// Trois conditions : coup d'envoi futur (marge 15 min), bon jour,
// non terminé. On rejoue la logique de runVictor sur des cas construits.
const MARGE = 15 * 60 * 1000;
function estJouable(f, maintenant, dateISO) {
  if (f.status === 'FT' || f.status === 'LIVE') return false;
  const debut = f.debutUTC ? new Date(f.debutUTC).getTime() : NaN;
  if (Number.isNaN(debut)) return false;
  if (debut - maintenant < MARGE) return false;
  if (String(f.debutUTC).slice(0, 10) !== dateISO) return false;
  return true;
}
const T = new Date('2026-08-21T05:00:00Z').getTime();   // 07:00 Paris, l'heure du cron
const J = '2026-08-21';

verifie('match du soir → jouable',
  estJouable({ status: 'NS', debutUTC: '2026-08-21T19:00:00Z' }, T, J), true);
// Le cas Corinthians vs Rosario : coup d'envoi 00:30 UTC, analyse à 05:00
verifie('match déjà commencé → écarté',
  estJouable({ status: 'NS', debutUTC: '2026-08-21T00:30:00Z' }, T, J), false);
// Le cas Go Ahead vs Den Haag vu par le job de 13h
verifie('commencé il y a 46 min → écarté',
  estJouable({ status: 'NS', debutUTC: '2026-08-23T10:15:00Z' },
             new Date('2026-08-23T11:01:00Z').getTime(), '2026-08-23'), false);
// Le cas NEC vs Excelsior : bon statut, mais programmé le lendemain
verifie('match du lendemain → écarté',
  estJouable({ status: 'NS', debutUTC: '2026-08-22T18:00:00Z' }, T, J), false);
verifie('coup d envoi dans 10 min → écarté (sous la marge)',
  estJouable({ status: 'NS', debutUTC: '2026-08-21T05:10:00Z' }, T, J), false);
verifie('coup d envoi dans 20 min → jouable',
  estJouable({ status: 'NS', debutUTC: '2026-08-21T05:20:00Z' }, T, J), true);
verifie('statut FT → écarté',
  estJouable({ status: 'FT', debutUTC: '2026-08-21T19:00:00Z' }, T, J), false);
verifie('statut LIVE → écarté',
  estJouable({ status: 'LIVE', debutUTC: '2026-08-21T19:00:00Z' }, T, J), false);
// Sans horodatage on ne peut rien affirmer : on refuse plutôt que de parier
verifie('horodatage inconnu → écarté',
  estJouable({ status: 'NS', debutUTC: null }, T, J), false);


// ══════════════════════════════════════════════
// Cache des cotes — chaque compétition interrogée coûte 2 crédits
// ══════════════════════════════════════════════
//
// Le palier gratuit de The Odds API donne 500 crédits par mois. Au 25/08,
// 380 étaient consommés — dont une part pure perte : une reprise de job
// repayait l'intégralité des cotes (arrivé les 24 et 25/08), et un
// déclenchement manuel juste après un cron aussi. Sans cotes, Victor ne
// calcule aucune value et ne publie rien : tomber à court arrête tout.

cacheVider();
verifie('cache vide → rien à lire',       cacheLire('soccer_epl'), null);

cacheEcrire('soccer_epl', [{ id: 'x' }]);
verifie('après écriture → relu',          cacheLire('soccer_epl')?.length, 1);
verifie('autre compétition non affectée', cacheLire('soccer_spain_la_liga'), null);

// L'expiration doit vraiment expirer, sinon une analyse de 13h servirait
// les cotes de 7h — le marché a bougé entre-temps.
cacheEcrire('soccer_serie_a', [{ id: 'y' }]);
const entree = cacheLire('soccer_serie_a');
verifie('entrée fraîche lisible',         entree?.length, 1);

cacheVider();
verifie('vidage effectif',                cacheLire('soccer_epl'), null);


// ══════════════════════════════════════════════
// Origine de la cote — publier sans marché, mais le dire
// ══════════════════════════════════════════════
//
// Décision du 25/08 : plutôt que de refuser un pronostic quand The Odds
// API ne couvre pas la compétition, on le publie en indiquant que la
// cote est estimée. Deux invariants en découlent, et ils doivent tenir :
//
//   1. validerEvent() ne doit JAMAIS rejeter un pronostic au seul motif
//      qu'il n'a pas de cote — sinon on aurait choisi l'option stricte
//      sans le vouloir, et les jours creux ne produiraient plus rien.
//   2. false ne doit pas se confondre avec « inconnu ». La colonne
//      distingue trois états : marché confirmé, estimation, et NULL pour
//      les pronostics antérieurs. Écrire `ev.cote_confirmee || null`
//      transformerait false en NULL et perdrait toute la mesure.

const evSansCote = {
  match: 'A vs B', equipe_a: 'A', equipe_b: 'B',
  pari_code: 'OU:OVER:2.5', pronostic_principal: 'Plus de 2.5 buts',
};
verifie('pronostic sans cote accepté', validerEvent(evSansCote).length, 0);

const evCoteVide = { ...evSansCote, cote_estimee: '' };
verifie('cote vide acceptée', validerEvent(evCoteVide).length, 0);

// La plausibilité reste contrôlée : une cote inventée reste bornée.
verifie('cote absurde refusée', validerEvent({ ...evSansCote, cote_estimee: 900 }).length, 1);
verifie('cote sous 1.01 refusée', validerEvent({ ...evSansCote, cote_estimee: 0.5 }).length, 1);
verifie('cote plausible acceptée', validerEvent({ ...evSansCote, cote_estimee: 1.85 }).length, 0);

// Le piège du booléen : `false || null` vaut null, `false ?? null` vaut false.
const enBase = (v) => (v ?? null);
verifie('marché confirmé → true',  enBase(true),  true);
verifie('estimation → false',      enBase(false), false);
verifie('inconnu → null',          enBase(undefined), null);

// ══════════════════════════════════════════════
// Un marché disponible doit être utilisé
// ══════════════════════════════════════════════
//
// Le 31/08 : 7 matchs cotés, et pourtant les 4 pronostics étaient des
// « Under 3.5 » et « Over 1.5 ». The Odds API ne publie que la ligne
// principale du bookmaker — 2.5 buts au football. evaluerValue ne
// trouvait donc aucune cote, retournait null, et le pari passait sans
// jamais être arbitré. 53 % de l'historique était dans ce cas : le
// garde-fou censé écarter les paris perdants ne servait à rien.

const marchesReels = { marches: {
  '1X2:HOME': 2.10, '1X2:DRAW': 3.40, '1X2:AWAY': 3.10,
  'OU:OVER:2.5': 1.95, 'OU:UNDER:2.5': 1.85,
} };

// evaluerValue trouve la ligne cotée → le pari est arbitrable
const arbitrable = evaluerValue(
  { pronostic_principal: 'Plus de 2.5 buts', probabilite: 0.60, equipe_a: 'A', equipe_b: 'B' },
  marchesReels);
verifie('seuil coté → value calculée', arbitrable !== null, true);
verifie('cote réelle reprise',         arbitrable?.cote, 1.95);

// Le seuil 3.5 n'est pas au menu : aucune cote, donc aucun arbitrage
const horsMarche = evaluerValue(
  { pronostic_principal: 'Moins de 3.5 buts', probabilite: 0.80, equipe_a: 'A', equipe_b: 'B' },
  marchesReels);
verifie('seuil non coté → non arbitrable', horsMarche, null);

const over15 = evaluerValue(
  { pronostic_principal: 'Plus de 1.5 buts', probabilite: 0.85, equipe_a: 'A', equipe_b: 'B' },
  marchesReels);
verifie('Over 1.5 → non arbitrable', over15, null);

// Les familles sans équivalent dans h2h/totals ne le seront jamais
const doubleChance = evaluerValue(
  { pronostic_principal: 'Double chance 1X', probabilite: 0.75, equipe_a: 'A', equipe_b: 'B' },
  marchesReels);
verifie('double chance → non arbitrable', doubleChance, null);

// Aucune donnée de marché : le pronostic reste publiable, avec mention
verifie('aucun marché → null sans erreur', evaluerValue({ pronostic_principal: 'Plus de 2.5 buts', probabilite: 0.6 }, null), null);

// La value reste calculée, pas déclarée : 0.60 × 1.95 − 1 = 0.17
verifie('value calculée juste', Math.round((arbitrable.value + Number.EPSILON) * 100) / 100, 0.17);

// ══════════════════════════════════════════════
// La cote du value bet vient du marché, elle aussi
// ══════════════════════════════════════════════
//
// Le 01/09, les trois pronostics avaient enfin une cote principale
// vérifiée — mais leur value bet portait une cote écrite par le modèle
// (1.87, 1.73, 2.74) que rien ne confirmait. Le défaut n'avait pas
// disparu, il s'était déplacé d'une ligne.
//
// On reproduit ici la résolution appliquée dans runVictor.

const marchesVb = {
  '1X2:HOME': 1.87, '1X2:DRAW': 3.50, '1X2:AWAY': 4.10,
  'OU:OVER:2.5': 1.73, 'OU:UNDER:2.5': 2.05,
};
function resoudreValueBet(valueBet, marches, equipeA, equipeB) {
  const nul = String(valueBet || '').trim().toLowerCase();
  if (!marches || !valueBet || nul === 'aucun' || nul === 'no bet' || nul === 'n/a') return { valueBet, cote: null };
  const cle  = marches[valueBet] != null ? valueBet : cleMarche(valueBet, equipeA, equipeB);
  const cote = cle ? marches[cle] : null;
  return cote ? { valueBet, cote } : { valueBet: 'aucun', cote: null };
}

// Code déjà dans le vocabulaire : la cote du marché est reprise
verifie('code coté → cote du marché', resoudreValueBet('1X2:HOME', marchesVb).cote, 1.87);
verifie('code coté → pari conservé', resoudreValueBet('1X2:HOME', marchesVb).valueBet, '1X2:HOME');
verifie('Over 2.5 coté → cote reprise', resoudreValueBet('OU:OVER:2.5', marchesVb).cote, 1.73);

// Texte libre des anciens formats : cleMarche fait la traduction
verifie('texte libre traduit', resoudreValueBet('Plus de 2.5 buts', marchesVb).cote, 1.73);

// Pari non coté : on le supprime plutôt que d'inventer une cote
verifie('DC non cotée → supprimé', resoudreValueBet('DC:1X', marchesVb).valueBet, 'aucun');
verifie('DC non cotée → cote nulle', resoudreValueBet('DC:1X', marchesVb).cote, null);
verifie('seuil non coté → supprimé', resoudreValueBet('OU:UNDER:3.5', marchesVb).valueBet, 'aucun');

// « aucun » reste « aucun », sans bruit
verifie('aucun préservé', resoudreValueBet('aucun', marchesVb).valueBet, 'aucun');
verifie('sans marché → intact', resoudreValueBet('1X2:HOME', null).cote, null);

// ══════════════════════════════════════════════
// Appariement : refuser plutôt que deviner
// ══════════════════════════════════════════════
//
// Avant le 03/09, teamsMatch acceptait un recouvrement de tokens de 0.5
// pile : deux noms de deux mots partageant le premier passaient. Vérifié
// par exécution : « Manchester United vs Arsenal » était apparié à
// « Manchester City 3-0 Arsenal », « Real Madrid vs Barcelona » à
// « Real Sociedad 1-4 Barcelona ». Le score d'un AUTRE match était écrit
// sur le pronostic, faussant le taux de réussite en silence.
//
// Et matchFixture prenait le PREMIER candidat trouvé, sans arbitrer.

const ft = (home, away) => ({ home, away, homeGoals: 1, awayGoals: 0, status: "FT", source: "test" });

// ── Les faux positifs doivent être refusés ──
verifie('Manchester United ≠ Manchester City',
  matchFixture('Manchester United vs Arsenal', [ft('Manchester City', 'Arsenal')]), null);
verifie('Real Madrid ≠ Real Sociedad',
  matchFixture('Real Madrid vs Barcelona', [ft('Real Sociedad', 'Barcelona')]), null);
verifie('Real Madrid ≠ Real Betis',
  matchFixture('Real Madrid vs Getafe', [ft('Real Betis', 'Getafe')]), null);
verifie('Atletico Madrid ≠ Real Madrid',
  matchFixture('Atletico Madrid vs Sevilla', [ft('Real Madrid', 'Sevilla')]), null);

// ── Les cas légitimes doivent survivre ──
verifie('alias USA conservé',
  matchFixture('USA vs Korea Republic', [ft('United States', 'South Korea')])?.home, 'United States');
verifie('nom court conservé',
  matchFixture('Internacional vs Clube do Remo', [ft('Internacional', 'Remo')])?.home, 'Internacional');
verifie('exact conservé',
  matchFixture('Nottingham Forest vs Everton', [ft('Nottingham Forest', 'Everton')])?.away, 'Everton');
verifie('ordre inversé conservé',
  matchFixture('Everton vs Nottingham Forest', [ft('Nottingham Forest', 'Everton')])?.home, 'Nottingham Forest');

// ── Ambiguïté : refuser ET signaler ──
// Deux rencontres du jour revendiquent le pronostic avec la même force.
// Trancher au hasard écrirait un score faux ; on refuse et on consigne.
let signalee = null;
const ambigu = matchFixture('Manchester vs Arsenal', [
  ft('Manchester United', 'Arsenal'),
  ft('Manchester City', 'Arsenal'),
], { onAmbigu: (d) => { signalee = d; } });
verifie('ambiguïté → aucun appariement', ambigu, null);
verifie('ambiguïté → signalée', signalee !== null, true);
verifie('ambiguïté → 2 candidats listés', signalee?.candidats?.length, 2);

// Un candidat EXACT bat une simple ressemblance : pas d'ambiguïté ici.
verifie('exact l\'emporte sur le flou',
  matchFixture('Manchester City vs Arsenal', [
    ft('Manchester United', 'Arsenal'),
    ft('Manchester City', 'Arsenal'),
  ])?.home, 'Manchester City');

// Aucun candidat : null, sans bruit.
verifie('aucun candidat → null', matchFixture('Ajax vs Feyenoord', [ft('PSV', 'Utrecht')]), null);
verifie('format invalide → null', matchFixture('Ajax', [ft('Ajax', 'PSV')]), null);


// ══════════════════════════════════════════════
// Incident du 21/09 au 01/10 — Victor muet onze jours
// ══════════════════════════════════════════════
//
// football-data ne renvoyait plus aucun match de la saison 2026-27. Forme et
// classement vides, chaque équipe « aucune donnée disponible », et prompt.js:30
// interdit de parier sur un tel match : gemini, groq et gemma ont tous rendu
// une liste vide. L'alerte disait « aucun pronostic produit par l'IA ».

const fxAf = (home, away, idH, idA, league = 39, season = 2026) => ({
  sport: 'Football', competition: 'Premier League', home, away,
  match: `${home} vs ${away}`, homeId: `af:${idH}`, awayId: `af:${idA}`,
  heure: '21:00', source: 'api-football', afLeagueId: league, afSeason: season,
});

// ── La couverture applique EXACTEMENT la règle du prompt ──
// Si ces deux mesures divergeaient, Victor pourrait annoncer des données
// que l'IA ne voit pas, ou l'inverse.
const fxVide = [fxAf('Arsenal', 'Chelsea', 42, 49)];
const couvVide = couvertureContexte(fxVide, new Map(), new Map());
verifie('couverture : 2 équipes comptées', couvVide.equipes, 2);
verifie('couverture : aucune documentée', couvVide.avecDonnees, 0);
verifie('prompt : la même équipe est bien marquée vide',
  formatFixturesForPrompt(fxVide).includes('Arsenal — aucune donnée disponible'), true);

const classementPartiel = new Map([['af:42', { position: 1, total: 20, points: 15, joues: 6 }]]);
const couvPartielle = couvertureContexte(fxVide, new Map(), classementPartiel);
verifie('couverture : classement seul suffit', couvPartielle.avecDonnees, 1);
verifie('prompt : équipe classée NON marquée vide',
  formatFixturesForPrompt(fxVide, { classement: classementPartiel }).includes('Arsenal — aucune donnée disponible'), false);
verifie('prompt : équipe non classée toujours marquée vide',
  formatFixturesForPrompt(fxVide, { classement: classementPartiel }).includes('Chelsea — aucune donnée disponible'), true);

verifie('aDesDonnees : identifiant absent', aDesDonnees(null, new Map([['x', {}]])), false);
verifie('aDesDonnees : forme seule', aDesDonnees('af:1', new Map([['af:1', { forme: 'WWDLW' }]])), true);

// ── Lecture d'une réponse /standings ──
const standingsOk = {
  errors: [],
  response: [{ league: { id: 39, name: 'Premier League', season: 2026, standings: [[
    { rank: 1, team: { id: 42, name: 'Arsenal' }, points: 16, form: 'WWDWW',
      all: { played: 6, goals: { for: 14, against: 4 } } },
    { rank: 2, team: { id: 49, name: 'Chelsea' }, points: 13, form: 'WDWLW',
      all: { played: 6, goals: { for: 11, against: 6 } } },
  ]] } }],
};
const lu = lireStandingsApiFootball(standingsOk);
verifie('standings : pas d\'erreur', lu.erreur, null);
verifie('standings : identifiant préfixé af:', lu.classement.has('af:42'), true);
verifie('standings : rang', lu.classement.get('af:42').position, 1);
verifie('standings : taille du tableau', lu.classement.get('af:42').total, 2);
verifie('standings : matchs joués', lu.classement.get('af:49').joues, 6);
verifie('standings : forme reprise', lu.forme.get('af:42').forme, 'WWDWW');
verifie('standings : buts marqués', lu.forme.get('af:42').marques, 14);

// Le format attendu par le prompt est respecté : la ligne se construit.
const ligne = formatFixturesForPrompt(fxVide, { classement: lu.classement, forme: lu.forme });
verifie('prompt : rang affiché', ligne.includes('1e/2 · 16pts en 6j'), true);
verifie('prompt : forme affichée', ligne.includes('forme WWDWW · 14 marqués / 4 encaissés sur 6 match(s)'), true);
verifie('prompt : plus aucune équipe marquée vide', ligne.includes('aucune donnée disponible'), false);

// Refus du plan gratuit : HTTP 200, mais `errors` renseigné.
const refus = lireStandingsApiFootball({ errors: { plan: 'Free plans do not have access to this season.' }, response: [] });
verifie('standings : refus du plan détecté', refus.erreur, 'Free plans do not have access to this season.');
verifie('standings : refus = aucune donnée', refus.classement.size, 0);

// Coupe : pas de classement, sans faire planter.
verifie('standings : coupe sans tableau', lireStandingsApiFootball({ errors: [], response: [] }).erreur !== null, true);
verifie('standings : réponse nulle', lireStandingsApiFootball(null).erreur !== null, true);

// Une équipe listée dans deux tableaux : le premier fait foi.
const doublon = lireStandingsApiFootball({ errors: [], response: [{ league: { name: 'L', standings: [
  [{ rank: 3, team: { id: 7 }, points: 9, all: { played: 4 } }],
  [{ rank: 1, team: { id: 7 }, points: 9, all: { played: 4 } }],
] } }] });
verifie('standings : premier tableau prioritaire', doublon.classement.get('af:7').position, 3);

// ── Sans clé, le secours le dit au lieu d'échouer en silence ──
// AF_KEY est lue au chargement du module : en test, elle est absente.
if (!process.env.API_FOOTBALL_KEY && !process.env.RAPIDAPI_KEY) {
  const sansCle = await getContexteApiFootball(fxVide);
  verifie('secours : clé absente annoncée', sansCle.rapport, 'clé API-Football absente');
  verifie('secours : aucune donnée inventée', sansCle.classement.size, 0);
}

// Le plafond reste sous la limite de 10 requêtes par minute du plan gratuit,
// une requête étant déjà consommée par fetchApiFootball.
verifie('secours : plafond compatible avec 10 req/min', MAX_LIGUES_SECOURS <= 9, true);

// ══════════════════════════════════════════════
// SECOURS ESPN — rapprochement par le nom, sans jamais deviner
// ══════════════════════════════════════════════
{
  const { ligueEspn, liguesConnues, lireClassementEspn, lireCalendrierEspn, apparierEquipe,
          getContexteEspn, viderCacheEspn } = await import('./espn.js');

  // ── Ligue d'un match ──
  verifie('espn : clé The Odds API', ligueEspn({ sportKey: 'soccer_epl', competition: 'EPL' }), 'eng.1');
  verifie('espn : code football-data', ligueEspn({ codeCompet: 'BSA', competition: 'Campeonato Brasileiro Série A' }), 'bra.1');
  verifie('espn : nom TheSportsDB', ligueEspn({ competition: 'German Bundesliga' }), 'ger.1');
  verifie('espn : nom avec accents et ponctuation', ligueEspn({ competition: 'German 2. Bundesliga' }), 'ger.2');
  // « Premier League » seul : Angleterre, Russie, Ukraine, Égypte… on ne devine pas.
  verifie('espn : nom ambigu refusé', ligueEspn({ competition: 'Premier League' }), null);
  verifie('espn : ligue inconnue', ligueEspn({ competition: 'UEFA European Under-21 Championship' }), null);
  verifie('espn : table de ligues non vide', liguesConnues().length > 20, true);

  // ── Classement ──
  const st = (rank, gp, pts, pf, pa) => [
    { name: 'rank', value: rank }, { name: 'gamesPlayed', value: gp }, { name: 'points', value: pts },
    { name: 'pointsFor', value: pf }, { name: 'pointsAgainst', value: pa },
  ];
  const equipe = (id, displayName, shortDisplayName, extra = {}) =>
    ({ team: { id, displayName, shortDisplayName, name: displayName, location: displayName, ...extra } });
  const classementPL = {
    name: 'English Premier League',
    children: [{ standings: { entries: [
      { ...equipe('382', 'Manchester City', 'Man City'), stats: st(1, 5, 15, 13, 5) },
      { ...equipe('360', 'Manchester United', 'Man United'), stats: st(7, 5, 8, 7, 6) },
      { ...equipe('331', 'Brighton & Hove Albion', 'Brighton'), stats: st(4, 5, 10, 9, 5) },
      { ...equipe('359', 'Arsenal', 'Arsenal'), stats: st(2, 5, 13, 11, 3) },
    ] } }],
  };
  const lu = lireClassementEspn(classementPL);
  verifie('espn classement : 4 équipes lues', lu.equipes.length, 4);
  verifie('espn classement : rang et points', [lu.equipes[0].position, lu.equipes[0].points, lu.equipes[0].joues].join(), '1,15,5');
  verifie('espn classement : buts pour / contre', [lu.equipes[0].bp, lu.equipes[0].bc].join(), '13,5');
  verifie('espn classement : taille du tableau', lu.equipes[0].total, 4);
  verifie('espn classement : nom de compétition', lu.equipes[0].compet, 'English Premier League');
  verifie('espn classement : vide = erreur', lireClassementEspn({ children: [] }).erreur !== null, true);
  verifie('espn classement : réponse absente = erreur', lireClassementEspn(null).erreur !== null, true);
  const mls = lireClassementEspn({ children: [
    { standings: { entries: [{ ...equipe('1', 'Inter Miami', 'Miami'), stats: st(1, 30, 60, 50, 30) }] } },
    { standings: { entries: [{ ...equipe('2', 'LA Galaxy', 'Galaxy'), stats: st(1, 30, 58, 55, 35) }] } },
  ] });
  verifie('espn classement : deux conférences lues', mls.equipes.map(e => e.id).join(), '1,2');

  // ── Rapprochement par le nom ──
  const eq = lu.equipes;
  verifie('apparier : nom identique', apparierEquipe('Manchester City', eq)?.id, '382');
  verifie('apparier : nom court ESPN', apparierEquipe('Man United', eq)?.id, '360');
  verifie('apparier : « and » au lieu de « & »', apparierEquipe('Brighton and Hove Albion', eq)?.id, '331');
  verifie('apparier : nom partiel unique', apparierEquipe('Brighton', eq)?.id, '331');
  verifie('apparier : alias d\'usage', apparierEquipe('Man Utd', eq)?.id, '360');
  verifie('apparier : « Manchester » seul est ambigu', apparierEquipe('Manchester', eq), null);
  verifie('apparier : équipe absente de la ligue', apparierEquipe('Vitória', eq), null);
  verifie('apparier : nom vide', apparierEquipe('', eq), null);
  const italie = [
    { id: '103', noms: ['AC Milan', 'Milan'] },
    { id: '110', noms: ['Internazionale', 'Inter'] },
  ];
  verifie('apparier : Inter Milan n\'est pas l\'AC Milan', apparierEquipe('Inter Milan', italie)?.id, '110');
  verifie('apparier : AC Milan', apparierEquipe('AC Milan', italie)?.id, '103');
  // Relevés le 02/12 par la sonde alias-espn.
  const bresil = [{ id: '3458', noms: ['Athletico Paranaense', 'Athletico-PR'] }, { id: '7632', noms: ['Atlético-MG'] }];
  verifie('apparier : Atletico Paranaense = Athletico Paranaense', apparierEquipe('Atletico Paranaense', bresil)?.id, '3458');
  verifie('apparier : Atletico Mineiro reste Atlético-MG', apparierEquipe('Atletico Mineiro', bresil)?.id, '7632');
  const mlsNoms = [{ id: '18966', noms: ['LAFC'] }, { id: '187', noms: ['LA Galaxy'] }];
  verifie('apparier : Los Angeles FC = LAFC', apparierEquipe('Los Angeles FC', mlsNoms)?.id, '18966');
  verifie('apparier : LA Galaxy reste LA Galaxy', apparierEquipe('LA Galaxy', mlsNoms)?.id, '187');
  verifie('apparier : Atalanta BC = Atalanta', apparierEquipe('Atalanta BC', [{ id: '105', noms: ['Atalanta'] }])?.id, '105');

  // ── Forme depuis le calendrier ──
  const match = (date, idA, nomA, sA, idB, nomB, sB, fini = true) => ({
    date, competitions: [{ date, status: { type: { completed: fini } }, competitors: [
      { team: { id: idA, displayName: nomA }, score: sA },
      { team: { id: idB, displayName: nomB }, score: sB },
    ] }],
  });
  const calendrier = { events: [
    match('2026-09-27T14:00Z', '359', 'Arsenal', { value: 3, displayValue: '3' }, '388', 'Coventry City', { value: 0, displayValue: '0' }),
    match('2026-08-22T14:00Z', '359', 'Arsenal', { value: 1 }, '382', 'Manchester City', { value: 1 }),
    match('2026-09-13T14:00Z', '360', 'Manchester United', '2', '359', 'Arsenal', '1'),
    match('2026-10-04T14:00Z', '359', 'Arsenal', null, '331', 'Brighton', null, false),
    match('2026-10-02T19:00Z', '359', 'Arsenal', { value: 9 }, '331', 'Brighton', { value: 0 }),
  ] };
  const fo = lireCalendrierEspn(calendrier, '359', '2026-10-02T05:00:00.000Z');
  verifie('espn forme : ordre chronologique, futur exclu', fo?.forme, 'NDV');
  verifie('espn forme : buts marqués / encaissés', [fo?.marques, fo?.encaisses].join(), '5,3');
  verifie('espn forme : matchs comptés', fo?.matchs, 3);
  verifie('espn forme : bilan lisible', fo?.bilan.split(' | ')[2], 'V 3-0 vs Coventry City');
  verifie('espn forme : aucun match joué = null', lireCalendrierEspn({ events: [] }, '359'), null);
  const six = { events: [1, 2, 3, 4, 5, 6].map(j =>
    match(`2026-09-0${j}T12:00Z`, '9', 'X', { value: j === 1 ? 0 : 2 }, '8', 'Y', { value: 1 })) };
  verifie('espn forme : cinq derniers seulement', lireCalendrierEspn(six, '9', '2026-10-01T00:00Z')?.forme, 'VVVVV');

  // ── Bout en bout, réseau simulé ──
  const fetchReel = globalThis.fetch;
  const appels = [];
  globalThis.fetch = async (url) => {
    appels.push(String(url));
    const corps = String(url).includes('/standings') ? classementPL
      : String(url).includes('/teams/359/') ? calendrier
      : { events: [] };
    return { ok: true, status: 200, json: async () => corps };
  };
  try {
    viderCacheEspn();
    const fx = [
      { home: 'Arsenal', away: 'Brighton', homeId: null, awayId: null, sportKey: 'soccer_epl', competition: 'EPL', source: 'odds-api' },
      { home: 'Man City', away: 'Manchester City', homeId: null, awayId: null, sportKey: 'soccer_epl', competition: 'EPL', source: 'odds-api' },
      { home: 'France U21', away: 'Luxembourg U21', homeId: 'tsdb:1', awayId: 'tsdb:2', competition: 'UEFA European Under-21 Championship' },
      { home: 'Manchester United', away: 'Arsenal', homeId: 'fd:66', awayId: 'tsdb:9', sportKey: 'soccer_epl' },
    ];
    const dejaConnu = new Map([['fd:66', { position: 3 }]]);
    const ctx = await getContexteEspn(fx, new Map(), dejaConnu, { maintenant: new Date('2026-10-02T05:00:00Z') });

    verifie('espn bout en bout : identifiant attribué au match sans id', fx[0].homeId, 'espn:359');
    verifie('espn bout en bout : classement rangé sous cet id', ctx.classement.get('espn:359')?.position, 2);
    verifie('espn bout en bout : forme calculée', ctx.forme.get('espn:359')?.forme, 'NDV');
    verifie('espn bout en bout : extérieur rapproché', ctx.classement.get(fx[0].awayId)?.position, 4);
    // Deux noms, une seule équipe : l'un des deux est faux, on ne garde rien.
    verifie('espn bout en bout : paire identique écartée', fx[1].homeId === null && fx[1].awayId === null, true);
    verifie('espn bout en bout : ligue non couverte intacte', fx[2].homeId, 'tsdb:1');
    verifie('espn bout en bout : id existant conservé', fx[3].awayId, 'tsdb:9');
    verifie('espn bout en bout : donnée rangée sous l\'id existant', ctx.classement.get('tsdb:9')?.position, 2);
    verifie('espn bout en bout : donnée déjà connue jamais écrasée', ctx.classement.has('fd:66'), false);
    verifie('espn bout en bout : rapport explicite', /hors couverture/.test(ctx.rapport) && /sans correspondance/.test(ctx.rapport), true);
    verifie('espn bout en bout : un seul classement demandé', appels.filter(u => u.includes('/standings')).length, 1);

    // Le second job de la journée réutilise le cache.
    const avant = appels.length;
    const fx2 = [{ home: 'Arsenal', away: 'Brighton', homeId: null, awayId: null, sportKey: 'soccer_epl' }];
    await getContexteEspn(fx2, new Map(), new Map(), { maintenant: new Date('2026-10-02T11:00:00Z') });
    verifie('espn cache : aucune nouvelle requête', appels.length, avant);

    // Une panne réseau est rapportée, jamais levée.
    viderCacheEspn();
    globalThis.fetch = async () => { throw new Error('réseau coupé'); };
    const enPanne = await getContexteEspn(
      [{ home: 'Arsenal', away: 'Brighton', homeId: null, awayId: null, sportKey: 'soccer_epl' }], new Map(), new Map());
    verifie('espn panne : rapportée', /réseau coupé/.test(enPanne.rapport), true);
    verifie('espn panne : aucune donnée inventée', enPanne.classement.size + enPanne.forme.size, 0);

    const rien = await getContexteEspn([{ home: 'A', away: 'B', competition: 'Inconnue' }]);
    verifie('espn : aucune ligue couverte annoncée', /aucune ligue couverte/.test(rien.rapport), true);

    // Coupe nationale (Coupe d'Italie, 02/12 : 0/2 équipes) : les équipes sont
    // cherchées dans les championnats du pays, chacune lue dans SA ligue.
    viderCacheEspn();
    const appelsCoupe = [];
    const classementDe = (equipes) => ({ name: 'Ligue', children: [{ standings: { entries: equipes.map(([id, nom, rang]) => ({
      team: { id, displayName: nom, shortDisplayName: nom },
      stats: [{ name: 'rank', value: rang }, { name: 'gamesPlayed', value: 14 }, { name: 'points', value: 30 }],
    })) } }] });
    globalThis.fetch = async (url) => {
      appelsCoupe.push(String(url));
      const corps = String(url).includes('/ita.1/standings') ? classementDe([['105', 'Atalanta', 4], ['103', 'AC Milan', 1]])
        : String(url).includes('/ita.2/standings') ? classementDe([['200', 'Sampdoria', 7]])
        : { events: [] };
      return { ok: true, status: 200, json: async () => corps };
    };
    const coupe = [{ home: 'Atalanta BC', away: 'Sampdoria', homeId: null, awayId: null, sportKey: 'soccer_italy_coppa_italia', competition: 'Coppa Italia', source: 'odds-api' }];
    const ctxCoupe = await getContexteEspn(coupe, new Map(), new Map());
    verifie('espn coupe : équipe de Serie A trouvée (« BC » ignoré)', coupe[0].homeId, 'espn:105');
    verifie('espn coupe : équipe de Serie B trouvée', coupe[0].awayId, 'espn:200');
    verifie('espn coupe : rang dans son championnat', ctxCoupe.classement.get('espn:200')?.position, 7);
    verifie('espn coupe : calendrier lu dans la ligue de l\'équipe',
      appelsCoupe.some(u => u.includes('/ita.2/teams/200/')) && appelsCoupe.some(u => u.includes('/ita.1/teams/105/')), true);
  } finally {
    globalThis.fetch = fetchReel;
    viderCacheEspn();
  }
}

// ══════════════════════════════════════════════
// AMÉLIORATIONS DU 02/10 — meilleure cote, cotes The Odds API, confiance, couverture
// ══════════════════════════════════════════════
{
  const { agregerEvenement, sportsAInterroger } = await import('./odds.js');
  const { validerEvent, PROBA_MIN } = await import('./core.js');
  const { alerteCouverture } = await import('./healthcheck.js');

  const evOdds = {
    home_team: 'Lens', away_team: 'Lille', bookmakers: [
      { title: 'Unibet', markets: [{ key: 'h2h', outcomes: [
        { name: 'Lens', price: 2.10 }, { name: 'Lille', price: 3.40 }, { name: 'Draw', price: 3.30 }] },
        { key: 'totals', outcomes: [{ name: 'Over', point: 2.5, price: 1.95 }, { name: 'Under', point: 2.5, price: 1.85 }] }] },
      { title: 'Betclic', markets: [{ key: 'h2h', outcomes: [
        { name: 'Lens', price: 2.20 }, { name: 'Lille', price: 3.20 }, { name: 'Draw', price: 3.25 }] }] },
    ],
  };
  const agr = agregerEvenement(evOdds);
  verifie('meilleure cote : domicile', agr.meilleures['1X2:HOME'].cote, 2.20);
  verifie('meilleure cote : bookmaker', agr.meilleures['1X2:HOME'].bookmaker, 'Betclic');
  verifie('meilleure cote : extérieur chez l\'autre bookmaker', agr.meilleures['1X2:AWAY'].bookmaker, 'Unibet');
  verifie('meilleure cote : over 2.5', agr.meilleures['OU:OVER:2.5'].cote, 1.95);
  verifie('la moyenne reste la cote de référence', agr.marches['1X2:HOME'], 2.15);
  const vbMeilleure = evaluerValue({ pari_code: '1X2:HOME', probabilite: 0.6 }, { marches: agr.marches, meilleures: agr.meilleures });
  verifie('value calculée sur la moyenne', vbMeilleure.cote, 2.15);
  verifie('meilleure cote transmise', vbMeilleure.meilleure.cote, 2.20);

  // Les matchs de The Odds API sont désormais cotés, sous le même plafond.
  const fxOdds = [
    { codeCompet: 'PL' }, { codeCompet: '', sportKey: 'soccer_usa_mls' }, { codeCompet: '', sportKey: 'soccer_usa_mls' },
    { codeCompet: '', sportKey: null, source: 'thesportsdb' },
  ];
  verifie('cotes : clés The Odds API interrogées', sportsAInterroger(fxOdds, 6).join(','), 'soccer_usa_mls,soccer_epl');
  verifie('cotes : plafond respecté', sportsAInterroger(fxOdds, 1).join(','), 'soccer_usa_mls');
  verifie('cotes : rien à interroger', sportsAInterroger([{ codeCompet: '' }]).length, 0);

  // Bande « Moyenne » retirée : sous 0.65, plus de publication.
  const evBase65 = { match: 'Lens vs Lille', equipe_a: 'Lens', equipe_b: 'Lille', pari_code: '1X2:HOME',
                     pronostic_principal: 'Victoire Lens' };
  verifie('confiance : seuil par défaut', PROBA_MIN, 0.65);
  verifie('confiance : 0.60 rejeté', validerEvent({ ...evBase65, probabilite: 0.60 }).some(m => /confiance insuffisante/.test(m)), true);
  verifie('confiance : score 3 rejeté', validerEvent({ ...evBase65, confiance_score: 3 }).some(m => /confiance insuffisante/.test(m)), true);
  verifie('confiance : 0.70 accepté', validerEvent({ ...evBase65, probabilite: 0.70, confiance_score: 4 }).some(m => /confiance insuffisante/.test(m)), false);

  // Couverture des données : alerte sous un tiers d'équipes documentées.
  verifie('couverture : 0/68 alerte', /0\/68/.test(alerteCouverture({ equipes: 68, avecDonnees: 0 }) || ''), true);
  verifie('couverture : 30/40 sans alerte', alerteCouverture({ equipes: 40, avecDonnees: 30 }), null);
  verifie('couverture : absente sans alerte', alerteCouverture(null), null);
}

// ══════════════════════════════════════════════
// VALUE DE MARCHÉ — le bon prix, sans IA (victor/valeur.js)
// ══════════════════════════════════════════════
{
  const { probasPuissance, probasJustesMatch, prixJuste, detecterValeursMarche, MIN_BOOKMAKERS, COTE_MAX_VALEUR } = await import('./valeur.js');
  const { confianceDepuisProba, EXIGER_COTE_MARCHE } = await import('./core.js');
  const { MENTION_PREVENTION } = await import('../bot/telegram.js');

  // Méthode de la puissance : somme à 1, plus de poids au favori qu'au prorata.
  const pp = probasPuissance([1.50, 4.00, 7.00]);
  const proche = (a, b, t = 1e-9) => Math.abs(a - b) <= t;
  verifie('puissance : somme à 1', proche(pp[0] + pp[1] + pp[2], 1), true);
  const somme = 1 / 1.5 + 1 / 4 + 1 / 7;
  verifie('puissance : outsider moins probable qu\'au prorata', pp[2] < (1 / 7) / somme, true);
  verifie('puissance : favori plus probable qu\'au prorata', pp[0] > (1 / 1.5) / somme, true);
  verifie('puissance : cote invalide refusée', probasPuissance([1.0, 2.0]), null);
  verifie('puissance : marché sans marge inchangé', proche(probasPuissance([2, 2])[0], 0.5), true);

  const marches = { '1X2:HOME': 2.00, '1X2:DRAW': 3.50, '1X2:AWAY': 4.00, 'OU:OVER:2.5': 1.90, 'OU:UNDER:2.5': 2.00 };
  const pj = probasJustesMatch(marches);
  verifie('justes : 1X2 complet', proche(pj['1X2:HOME'] + pj['1X2:DRAW'] + pj['1X2:AWAY'], 1), true);
  verifie('justes : over/under complet', proche(pj['OU:OVER:2.5'] + pj['OU:UNDER:2.5'], 1), true);
  verifie('justes : marché incomplet ignoré', probasJustesMatch({ '1X2:HOME': 2, '1X2:DRAW': 3.5 })['1X2:HOME'], undefined);

  const cotesMatchV = { marches, bookmakers: 9, meilleures: {
    '1X2:HOME': { cote: 2.30, bookmaker: 'Betclic' }, '1X2:DRAW': { cote: 3.55, bookmaker: 'Unibet' },
    '1X2:AWAY': { cote: 4.05, bookmaker: 'Unibet' }, 'OU:OVER:2.5': { cote: 1.92, bookmaker: 'Winamax' },
    'OU:UNDER:2.5': { cote: 2.02, bookmaker: 'Winamax' } } };
  const prix = prixJuste(cotesMatchV, '1X2:HOME');
  verifie('prix juste : cote = 1 / probabilité', proche(prix.coteJuste * prix.probaJuste, 1), true);
  verifie('prix juste : trop peu de bookmakers, pas de consensus', prixJuste({ ...cotesMatchV, bookmakers: MIN_BOOKMAKERS - 1 }, '1X2:HOME'), null);

  const fxV = [{ fixtureId: 'e1', home: 'Lens', away: 'Lille', heure: '21:00', competition: 'Ligue 1' },
               { fixtureId: 'e2', home: 'A', away: 'B' }];
  const sig = detecterValeursMarche(fxV, new Map([['e1', cotesMatchV]]), { seuil: 0.02 });
  verifie('value de marché : un signal sur le match coté', sig.length, 1);
  verifie('value de marché : la ligne la plus avantageuse', sig[0]?.pari_code, '1X2:HOME');
  verifie('value de marché : bookmaker indiqué', sig[0]?.bookmaker, 'Betclic');
  verifie('value de marché : libellé lisible', sig[0]?.libelle, 'Victoire Lens');
  verifie('value de marché : avantage = cote × proba juste − 1', proche(sig[0].avantage, 2.30 * sig[0].probaJuste - 1), true);
  verifie('value de marché : au prix juste, rien', detecterValeursMarche(fxV, new Map([['e1', { ...cotesMatchV,
    meilleures: { '1X2:HOME': { cote: 1.95, bookmaker: 'X' } } }]])).length, 0);
  verifie('value de marché : cote extrême ignorée', detecterValeursMarche(fxV, new Map([['e1', { ...cotesMatchV,
    meilleures: { '1X2:AWAY': { cote: 15, bookmaker: 'X' } } }]])).length, 0);
  verifie('value de marché : pas de consensus sous 5 bookmakers', detecterValeursMarche(fxV,
    new Map([['e1', { ...cotesMatchV, bookmakers: 3 }]])).length, 0);
  // Plafond du 02/12 : rien à 2,60 et plus (cote nette), même avec un gros avantage.
  verifie('value de marché : plafond 2,60 par défaut', COTE_MAX_VALEUR, 2.6);
  const outsider = { ...cotesMatchV, meilleures: { '1X2:AWAY': { cote: 4.60, bookmaker: 'Unibet' } } };
  verifie('value de marché : outsider à 4,60 non publié', detecterValeursMarche(fxV, new Map([['e1', outsider]])).length, 0);
  verifie('value de marché : plafond réglable', detecterValeursMarche(fxV, new Map([['e1', outsider]]), { coteMax: 10 }).length, 1);

  // La confiance découle de la probabilité, jamais de l'IA.
  verifie('confiance : 0,80 → Très élevée', confianceDepuisProba(0.80)?.confiance_score, 5);
  verifie('confiance : 0,70 → Élevée', confianceDepuisProba(0.70)?.confiance, 'Élevée');
  verifie('confiance : sous le seuil, aucune', confianceDepuisProba(0.60), null);
  verifie('confiance : probabilité absente', confianceDepuisProba(undefined), null);
  verifie('cote de marché exigée par défaut', EXIGER_COTE_MARCHE, true);
  verifie('mention de prévention présente', /09 74 75 13 13/.test(MENTION_PREVENTION) && /18 ans/.test(MENTION_PREVENTION), true);
}

// ══════════════════════════════════════════════
// SUIVI DES VALUES DE MARCHÉ — notation et bilan (victor/valeur-suivi.js)
// ══════════════════════════════════════════════
{
  const { lireScoresEspn, trouverScore, resumerBilan } = await import('./valeur-suivi.js');
  const { texteBilan } = await import('../bot/telegram.js');

  const evE = (idD, nomD, sd, idE, nomE, se, fini = true) => ({ competitions: [{ status: { type: { completed: fini } },
    competitors: [
      { homeAway: 'home', team: { id: idD, displayName: nomD, shortDisplayName: nomD }, score: sd },
      { homeAway: 'away', team: { id: idE, displayName: nomE, shortDisplayName: nomE }, score: se },
    ] }] });
  const scores = lireScoresEspn({ events: [
    evE('1', 'RC Lens', '2', '2', 'Lille OSC', '1'),
    evE('3', 'Paris Saint-Germain', { value: 3 }, '4', 'Marseille', { value: 0 }),
    evE('5', 'Nice', '0', '6', 'Monaco', '0', false),
  ] });
  verifie('scores ESPN : matchs terminés seulement', scores.length, 2);
  verifie('scores ESPN : score objet ou chaîne', [scores[0].butsDom, scores[1].butsDom].join(','), '2,3');

  const trouve = trouverScore({ equipe_a: 'Lens', equipe_b: 'Lille' }, scores);
  verifie('notation : match retrouvé par le nom', trouve ? `${trouve.butsDom}-${trouve.butsExt}` : null, '2-1');
  verifie('notation : domicile et extérieur non inversés', trouverScore({ equipe_a: 'Lille', equipe_b: 'Lens' }, scores), null);
  verifie('notation : match absent', trouverScore({ equipe_a: 'Nice', equipe_b: 'Monaco' }, scores), null);

  const bil = resumerBilan([
    { gagne: true, cote: 2.20, avantage: 0.05 }, { gagne: false, cote: 1.90, avantage: 0.03 },
    { gagne: true, cote: 1.80, avantage: 0.04 }, { gagne: null, cote: 3.0, avantage: 0.1 },
  ]);
  verifie('bilan : seuls les signaux notés comptent', bil.n, 3);
  verifie('bilan : profit en unités', Number(bil.profit.toFixed(4)), 1.0);
  verifie('bilan : rendement', Number(bil.rendement.toFixed(4)), 0.3333);
  verifie('bilan : vide', resumerBilan([]).rendement, null);

  const txt = texteBilan({ victor: [{ gagne: true, cote: 2 }, { gagne: false, cote: 1.8 }], marche: { total: bil, trenteJours: bil } });
  verifie('texte du bilan : rendement Victor', /2 paris à cote de marché · 1 gagnés · rendement \+0\.0 %/.test(txt), true);
  verifie('texte du bilan : values de marché', /3 signaux · 2 gagnés/.test(txt), true);
  verifie('texte du bilan : mise en garde', /aucune garantie de gain/.test(txt) && /09 74 75 13 13/.test(txt), true);
  verifie('texte du bilan : suivi vide annoncé', /en cours de constitution/.test(texteBilan({ victor: [] })), true);
}

// ══════════════════════════════════════════════
// SITE WEB — probabilités calculées, échappement, quota des cotes
// ══════════════════════════════════════════════
{
  const P = await import('../public/js/modules/probabilites.js');
  const { echapperHtml, assainir } = await import('../public/js/modules/securite.js');
  const { creerCacheProxyCotes } = await import('./cache-proxy-cotes.js');
  const proche = (a, b, t) => Math.abs(a - b) <= t;

  const ro = { bookmakers: { a: { home: 2.10, draw: 3.40, away: 3.60 }, b: { home: 2.05, draw: 3.50, away: 3.70 },
                             c: { home: null, draw: 3.4, away: 3.6 } } };
  verifie('cotes moyennes : lignes incomplètes ignorées', P.cotesMoyennes(ro).n, 2);
  const r = P.probabilitesDepuisCotes(ro);
  verifie('site : 1X2 somme à 1', proche(r.proba.home + r.proba.draw + r.proba.away, 1, 1e-9), true);
  // Les intensités doivent reproduire les probabilités de victoire du marché.
  const m = P.matriceScores(r.lambdaDom, r.lambdaExt);
  let h = 0, a = 0; m.forEach((l, i) => l.forEach((q, j) => { if (i > j) h += q; if (i < j) a += q; }));
  verifie('site : Poisson reproduit P(domicile)', proche(h, r.proba.home, 0.005), true);
  verifie('site : Poisson reproduit P(extérieur)', proche(a, r.proba.away, 0.005), true);
  verifie('site : favori domicile → plus de buts attendus', r.lambdaDom > r.lambdaExt, true);
  verifie('site : trois scores, du plus probable au moins', r.scores.length === 3 && r.scores[0].p >= r.scores[2].p, true);
  verifie('site : over et BTTS sont des probabilités', r.over25 > 0 && r.over25 < 1 && r.btts > 0 && r.btts < 1, true);
  verifie('site : sans cotes, rien n\'est inventé', P.probabilitesDepuisCotes(null), null);
  verifie('site : pourcentages à 100 exactement', P.pourcentages100([0.4667, 0.2745, 0.2588]).reduce((x, y) => x + y, 0), 100);
  verifie('site : pourcentages arrondis au plus juste', P.pourcentages100([0.4667, 0.2745, 0.2588]).join(','), '47,27,26');

  verifie('XSS : balise échappée', echapperHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  verifie('XSS : guillemets échappés', echapperHtml(`"'`), '&quot;&#39;');
  const sain = assainir({ nom: '<b>Lens</b>', n: 3, ok: true, liste: ['<i>'], sous: { t: '&' } });
  verifie('XSS : copie profonde assainie', [sain.nom, sain.n, sain.ok, sain.liste[0], sain.sous.t].join('|'), '&lt;b&gt;Lens&lt;/b&gt;|3|true|&lt;i&gt;|&amp;');

  let t = Date.parse('2026-10-02T10:00:00Z');
  const cache = creerCacheProxyCotes({ ttlMs: 3600_000, maxParJour: 2, maintenant: () => t });
  verifie('quota : vide au départ', cache.frais('epl'), null);
  verifie('quota : appel permis', cache.peutPayer(), true);
  cache.enregistrer('epl', [1]); cache.enregistrer('l1', [2]);
  verifie('quota : réponse servie depuis le cache', cache.frais('epl')?.[0], 1);
  verifie('quota : budget du jour épuisé', cache.peutPayer(), false);
  t += 2 * 3600_000;
  verifie('quota : cache périmé', cache.frais('epl'), null);
  verifie('quota : réponse périmée encore servie', cache.perime('epl')?.[0], 1);
  t += 24 * 3600_000;
  verifie('quota : nouveau jour, budget rechargé', cache.peutPayer(), true);

  // ── Écran « Value de marché » ──
  const V = await import('../public/js/modules/valeurs.js');
  verifie('value : mise 1 % de la bankroll', V.miseConseillee(250), 2.5);
  verifie('value : mise plancher 0,5', V.miseConseillee(10), 0.5);
  verifie('value : pas de bankroll, pas de mise', V.miseConseillee(null), null);
  const sig = { match: '<b>Lens</b> vs Lille', competition: 'Ligue 1', libelle: 'Victoire Lens', pari_code: '1X2:1',
                cote: 2.3, bookmaker: 'Unibet', proba_juste: 0.45, avantage: 0.035, nb_bookmakers: 9,
                debut_utc: '2026-10-02T19:00:00Z' };
  const carte = V.carteValeur(sig, { bankroll: 200 });
  verifie('value : nom échappé', carte.includes('&lt;b&gt;Lens') && !carte.includes('<b>Lens'), true);
  verifie('value : prix juste = 1 / proba', carte.includes('2.22'), true);
  verifie('value : avantage affiché', carte.includes('+3.5 %'), true);
  verifie('value : heure de Paris', carte.includes('21:00'), true);
  // Gain constant (02/12) : à 2,30, viser +1 % → 0,77 % de 200 € ≈ 1,5 €.
  verifie('value : mise à gain constant affichée', carte.includes('1,5 €') && carte.includes('0,8 %'), true);
  verifie('value : mise à gain constant', V.miseConseillee(200, 2.3), 1.5);
  verifie('value : sans bankroll, la part seulement', V.carteValeur(sig).includes('0,8 %') && !V.carteValeur(sig).includes('€'), true);
  const vide = V.htmlEcranValeurs({ valeurs: { aujourdhui: [], notees: [] }, bilan: null });
  verifie('value : jour sans signal expliqué', vide.includes('Aucune value aujourd'), true);
  verifie('value : mention de prévention', vide.includes('09 74 75 13 13'), true);
  const bil = V.htmlBilan({ victor: { n: 55, gagnes: 30, rendement: -0.047, profit: -2.6, coteMoyenne: 1.8 },
                            marche: { total: { n: 0 } } });
  verifie('bilan : rendement négatif affiché tel quel', bil.includes('−4.7 %'), true);
  verifie('bilan : value sans historique', bil.includes('Suivi en cours'), true);
  const not = V.htmlNotees([{ date: '2026-09-30', match: 'A vs B', libelle: 'Nul', cote: 3.4, gagne: false, score_reel: '1-0' }]);
  verifie('bilan : perte listée', not.includes('vm-res ko') && not.includes('30/09'), true);
  verifie('value : erreur serveur', V.htmlEcranValeurs({ erreur: true }).includes('Réessayer'), true);

  // ── Fusion des doublons : la clé de cotes survit ──
  const { dedupe } = await import('./sources.js');
  const fusion = dedupe([
    { source: 'api-football', home: 'Sunderland', away: 'Leeds United', debutUTC: '2026-10-03T14:00:00Z', codeCompet: '' },
    { source: 'odds-api', home: 'Sunderland', away: 'Leeds United', debutUTC: '2026-10-03T14:00:00Z', sportKey: 'soccer_epl' },
  ]);
  verifie('fusion : la fiche API-Football l\'emporte', fusion.length === 1 && fusion[0].source === 'api-football', true);
  verifie('fusion : elle garde la clé de cotes', fusion[0].sportKey, 'soccer_epl');

  // ── Bilan des pronos de la veille (Telegram, 10h) ──
  const { texteRecapVeille } = await import('../bot/telegram.js');
  const RC = await import('./recap.js');
  verifie('veille : la veille en heure de Paris', RC.veilleParis(new Date('2026-10-04T23:30:00Z')), '2026-10-04');
  verifie('veille : un matin à Paris', RC.veilleParis(new Date('2026-10-04T08:00:00Z')), '2026-10-03');
  const rv = texteRecapVeille({ date: '2026-10-03', pronos: [
    { equipe_a: 'Lens', equipe_b: 'Lille', pronostic_principal: 'Victoire Lens', pari_code: '1X2:HOME', cote_estimee: '2.45', cote_confirmee: true, pronostic_correct: true, score_reel: '2-1' },
    { equipe_a: 'Getafe', equipe_b: 'Osasuna', pronostic_principal: 'Plus de 2,5 buts', pari_code: 'OU:OVER:2.5', cote_estimee: '2.10', cote_confirmee: true, pronostic_correct: false, score_reel: '0-0' },
    { equipe_a: 'Flamengo', equipe_b: 'Santos', pronostic_principal: 'Victoire Flamengo', pari_code: '1X2:HOME', cote_estimee: '1.60', cote_confirmee: true, pronostic_correct: null } ],
    valeurs: [{ match: 'A vs B', cote: 3.2, gagne: false }, { match: 'C vs D', cote: 2.2, gagne: true }],
    bilan: { victor: { n: 66, rendement: -0.041 }, marche: { total: { n: 2, rendement: 0.1 } } } });
  verifie('veille : chaque prono avec son résultat', ['✅ *Lens', '❌ *Getafe', '⏳ *Flamengo'].every(x => rv.includes(x)), true);
  verifie('veille : score affiché', rv.includes('2-1') && rv.includes('0-0'), true);
  verifie('veille : prono en attente signalé', rv.includes('résultat pas encore connu') && rv.includes('(1 en attente)'), true);
  verifie('veille : gain à mise fixe (+1,45 − 1)', rv.includes('+0.45 u'), true);
  verifie('veille : values de la veille', rv.includes('1/2'), true);
  verifie('veille : bilan cumulé négatif affiché', rv.includes('−4.1 %'), true);
  verifie('veille : mention de prévention', rv.includes('09 74 75 13 13') || rv.includes('18 ans'), true);
  verifie('veille : jour sans prono', texteRecapVeille({ date: '2026-10-03', pronos: [], valeurs: [], bilan: {} }).includes('aucun prono'), true);

  // ── Règlement automatique de « Mes paris » ──
  const RG = await import('./reglement.js');
  const finis = [
    { home: 'Lens', away: 'Lille', homeGoals: 2, awayGoals: 1 },
    { home: 'Getafe', away: 'Osasuna', homeGoals: 0, awayGoals: 0 },
    { home: 'Arsenal', away: 'Chelsea', homeGoals: 1, awayGoals: 3 },
  ];
  verifie('règlement : match lu dans le texte', RG.equipesDuMatch('Lens – Lille').join('|'), 'Lens|Lille');
  verifie('règlement : victoire domicile gagnée (code)', RG.regler({ id: 'a', match: 'Lens – Lille', pari_code: '1X2:HOME' }, finis).resultat, 'gagne');
  verifie('règlement : pari relu dans le texte', RG.regler({ id: 'b', match: 'Getafe - Osasuna', pari: 'Moins de 2,5 buts' }, finis).resultat, 'gagne');
  verifie('règlement : score vu du bon côté si match inversé', RG.regler({ id: 'c', match: 'Chelsea vs Arsenal', pari: 'Victoire Chelsea' }, finis).resultat, 'gagne');
  verifie('règlement : score rendu', RG.regler({ id: 'c', match: 'Chelsea vs Arsenal', pari: 'Victoire Chelsea' }, finis).score, '3-1');
  verifie('règlement : pari perdu', RG.regler({ id: 'd', match: 'Lens – Lille', pari: 'Les deux équipes ne marquent pas' }, finis).resultat, 'perdu');
  verifie('règlement : match absent → attente', RG.regler({ id: 'e', match: 'Nice – Lyon', pari: 'Victoire Nice' }, finis).statut, 'non_trouve');
  verifie('règlement : pari illisible → attente', RG.regler({ id: 'f', match: 'Lens – Lille', pari: 'Lens gagne et plus de 2,5 buts' }, finis).statut, 'pari_illisible');
  verifie('règlement : combiné gagné', RG.regler({ id: 'g', match: 'Lens – Lille + Getafe – Osasuna', pari: 'Victoire Lens + Moins de 2,5 buts' }, finis).resultat, 'gagne');
  verifie('règlement : combiné perdu dès une sélection perdue', RG.regler({ id: 'h', legs: [
    { match: 'Lens – Lille', pari_code: '1X2:HOME' }, { match: 'Arsenal – Chelsea', pari_code: '1X2:HOME' }] }, finis).resultat, 'perdu');
  verifie('règlement : combiné incomplet → attente', RG.regler({ id: 'i', legs: [
    { match: 'Lens – Lille', pari_code: '1X2:HOME' }, { match: 'Nice – Lyon', pari_code: '1X2:HOME' }] }, finis).statut, 'non_trouve');
  verifie('règlement : deux candidats → on ne devine pas', RG.trouverScore('Lens', 'Lille', [...finis, { home: 'Lens', away: 'Lille', homeGoals: 0, awayGoals: 0 }]), null);

  const PX = await import('../public/js/modules/paris.js');
  verifie('mes paris : code depuis le marché d\'une analyse', [PX.codeDepuisMarche('1'), PX.codeDepuisMarche('Over 2.5'), PX.codeDepuisMarche('BTTS')].join(','), '1X2:HOME,OU:OVER:2.5,BTTS:YES');
  const nowR = new Date('2026-10-04T12:00:00Z');
  const lst = [
    { id: '1', date: '2026-10-03', resultat: 'attente' }, { id: '2', date: '2026-10-05', resultat: 'attente' },
    { id: '3', date: '2026-09-25', resultat: 'attente' }, { id: '4', date: '2026-10-02', resultat: 'gagne' },
    { id: '5', date: '2026-10-01', resultat: 'attente', auto_statut: 'pari_illisible' },
  ];
  verifie('mes paris : seuls les paris passés en attente sont soumis', PX.parisARegler(lst, nowR).map(p => p.id).join(','), '1,3');
  const app = PX.appliquerReglements(lst, [{ id: '1', resultat: 'gagne', score: '2-1' }, { id: '3', statut: 'non_trouve' }], nowR);
  verifie('mes paris : résultat appliqué', [app.regles, app.paris[0].resultat, app.paris[0].score, app.paris[0].regle_auto].join(','), '1,gagne,2-1,true');
  verifie('mes paris : introuvable après 3 jours', app.paris[2].auto_statut, 'introuvable');
  const pc = PX.creerPari({ match: 'Lens – Lille', pari: 'Victoire Lens', cote: 2, mise: 5, equipe_a: 'Lens', equipe_b: 'Lille', pari_code: '1X2:HOME' }).pari;
  verifie('mes paris : identité du match conservée', [pc.equipe_a, pc.equipe_b, pc.pari_code].join('|'), 'Lens|Lille|1X2:HOME');

  // ── Alias ESPN relevés le 03/10 ──
  const ES = await import('./espn.js');
  const eq = (id, ...noms) => ({ id, noms });
  verifie('ESPN : apostrophe (Newells → Newell\'s)', ES.apparierEquipe('Newells Old Boys', [eq('14', "Newell's Old Boys", "Newell's"), eq('5', 'Boca Juniors')])?.id, '14');
  verifie('ESPN : préfixe SD (SD Eibar → Eibar)', ES.apparierEquipe('SD Eibar', [eq('3752', 'Eibar'), eq('1', 'Real Oviedo')])?.id, '3752');
  verifie('ESPN : suffixe d\'État (Nautico PE → Náutico)', ES.apparierEquipe('Nautico PE', [eq('7633', 'Náutico'), eq('2', 'Sport Recife')])?.id, '7633');
  verifie('ESPN : alias Atletico Mineiro → Atlético-MG', ES.apparierEquipe('Atletico Mineiro', [eq('7632', 'Atlético-MG'), eq('3', 'Athletico-PR')])?.id, '7632');
  verifie('ESPN : alias Bragantino-SP', ES.apparierEquipe('Bragantino-SP', [eq('6079', 'Red Bull Bragantino', 'Bragantino'), eq('4', 'Santos')])?.id, '6079');

  // ── Réserve de crédits The Odds API pour Victor ──
  const QC = await import('./quota-cotes.js');
  QC.reinitialiserQuota();
  const entetes = (o) => ({ get: (k) => (k in o ? o[k] : null) });
  const apm = new Date('2026-11-03T15:00:00Z');   // 16h à Paris : Victor a déjà fait son matin
  verifie('quota : inconnu → le site peut acheter', QC.sitePeutAcheter(apm), true);
  QC.noterQuota(entetes({ 'x-requests-remaining': '320', 'x-requests-used': '180' }), apm);
  verifie('quota : solde lu dans les en-têtes', [QC.etatQuota(apm).restants, QC.etatQuota(apm).utilises].join(','), '320,180');
  verifie('quota : au-dessus de la réserve → achat permis', QC.sitePeutAcheter(apm), true);
  QC.noterQuota(entetes({ 'x-requests-remaining': String(QC.RESERVE_VICTOR) }), apm);
  verifie('quota : à la réserve → achat refusé au site', QC.sitePeutAcheter(apm), false);
  QC.noterQuota(entetes({}), apm);
  verifie('quota : réponse sans en-tête → solde conservé', QC.etatQuota(apm).restants, QC.RESERVE_VICTOR);
  QC.reinitialiserQuota();

  // ── Budget du jour (03/11) : le solde réparti sur les jours qui restent ──
  verifie('budget : jours restants (3 novembre → 28)', QC.joursRestantsDuMois(new Date('2026-11-03T12:00:00Z')), 28);
  verifie('budget : dernier jour du mois → 1', QC.joursRestantsDuMois(new Date('2026-10-31T12:00:00Z')), 1);
  const matin = new Date('2026-11-03T05:30:00Z'), treize = new Date('2026-11-03T12:00:00Z');
  verifie('budget : inconnu tant qu\'aucun solde lu', QC.budgetDuJour(matin), null);
  QC.noterQuota(entetes({ 'x-requests-remaining': '430' }), matin);           // (430 − 10) / 28 = 15 par jour
  verifie('budget : allocation du jour', QC.budgetDuJour(matin).allocation, 15);
  verifie('budget : avant 7h, le site laisse sa part à Victor', QC.sitePeutAcheter(matin), true);
  QC.noterQuota(entetes({ 'x-requests-remaining': '426' }), matin);           // le site a dépensé 4 : 11 restent, Victor en veut 12
  verifie('budget : le site ne mange pas le matin de Victor', QC.sitePeutAcheter(matin), false);
  verifie('budget : le premier achat de Victor passe toujours', QC.victorPeutAcheter(2, matin), true);
  QC.noterAchatVictor(matin);
  QC.noterQuota(entetes({ 'x-requests-remaining': '414' }), matin);           // Victor : 12 crédits
  verifie('budget : dépense lue dans l\'en-tête', QC.budgetDuJour(matin).depense, 16);
  verifie('budget : à 13h, budget dépassé → Victor relit les cotes du matin', QC.victorPeutAcheter(2, treize), false);
  verifie('budget : le site aussi s\'arrête', QC.sitePeutAcheter(treize), false);
  const demain = new Date('2026-11-04T05:30:00Z');
  QC.noterQuota(entetes({ 'x-requests-remaining': '414' }), demain);
  verifie('budget : le lendemain, nouveau budget', QC.budgetDuJour(demain).reste, Math.floor((414 - 10) / 27));
  verifie('budget : mois à sec → plus aucun achat', (QC.noterQuota(entetes({ 'x-requests-remaining': '11' }), demain), QC.victorPeutAcheter(2, demain)), false);
  QC.noterQuota(entetes({ 'x-requests-remaining': '500' }), new Date('2026-12-01T05:30:00Z'));
  verifie('budget : quota rechargé le 1er → nouveau départ', QC.budgetDuJour(new Date('2026-12-01T05:30:00Z')).allocation, Math.floor(490 / 31));
  QC.reinitialiserQuota();

  // ── Combinés honnêtes ──
  const CBs = await import('./combines.js');
  const evOdds = (home, away, c) => ({ id: home, home_team: home, away_team: away, commence_time: '2026-10-03T18:00:00Z',
    bookmakers: Array.from({ length: 6 }, (_, i) => ({ key: `b${i}`, title: `B${i}`, markets: [{ key: 'h2h', outcomes: [
      { name: home, price: c[0] }, { name: 'Draw', price: c[1] }, { name: away, price: c[2] }] }] })) });
  const caches = [{ sport: 'soccer_epl', evenements: [evOdds('Arsenal', 'Chelsea', [1.9, 3.6, 4.2]), evOdds('Everton', 'Fulham', [2.5, 3.2, 2.9])] }];
  verifie('combiné : évènement trouvé par les deux équipes', CBs.trouverEvenement('Arsenal FC', 'Chelsea FC', caches)?.ev.id, 'Arsenal');
  verifie('combiné : équipe inconnue → rien', CBs.trouverEvenement('Arsenal', 'Spurs', caches), null);
  verifie('combiné : heure de Paris (été)', CBs.debutVictor({ date: '2026-10-02', heure: '21:00' }), '2026-10-02T19:00:00.000Z');
  verifie('combiné : heure de Paris (hiver)', CBs.debutVictor({ date: '2026-12-02', heure: '21:00' }), '2026-12-02T20:00:00.000Z');
  const maint = new Date('2026-10-03T10:00:00Z');
  const sel = CBs.selectionsDuJour({ maintenant: maint, caches,
    valeurs: [{ id: 1, match: 'Lens vs Lille', competition: 'Ligue 1', debut_utc: '2026-10-03T19:00:00Z', pari_code: '1X2:HOME', libelle: 'Victoire Lens', cote: '2.45', bookmaker: 'Unibet', proba_juste: '0.42' },
              { id: 2, match: 'Nice vs Lyon', debut_utc: '2026-10-03T08:00:00Z', pari_code: '1X2:HOME', cote: 2.1, proba_juste: 0.5 }],
    pronos: [{ id: 9, date: '2026-10-03', heure: '20:00', equipe_a: 'Arsenal', equipe_b: 'Chelsea', pari_code: '1X2:HOME', pronostic_principal: 'Victoire Arsenal', cote_estimee: '1.9', cote_confirmee: true },
             { id: 10, date: '2026-10-03', heure: '20:00', equipe_a: 'A', equipe_b: 'B', pari_code: 'DC:1X', cote_estimee: 1.3, cote_confirmee: true },
             { id: 11, date: '2026-10-03', heure: '20:00', equipe_a: 'C', equipe_b: 'D', pari_code: '1X2:AWAY', cote_estimee: 2, cote_confirmee: false }] });
  verifie('combiné : match commencé, double chance et cote estimée écartés', sel.map(x => x.id).join(','), 'v-1-1X2:HOME,p-9');
  const pArs = sel.find(x => x.id === 'p-9').proba_juste;
  verifie('combiné : proba juste de Victor recalculée sur les cotes (marge retirée)', pArs > 1 / 1.9 * 0.9 && pArs < 1 / 1.9, true);

  const CB = await import('../public/js/modules/combines.js');
  const L = (id, match, cote, pj) => ({ id, source: 'value', match, libelle: 'x', cote, proba_juste: pj });
  const r2 = CB.evaluerCombine([L('a', 'A – B', 2, 0.55), L('b', 'C – D', 1.8, 0.6)]);
  verifie('combiné : cote = produit', r2.cote.toFixed(2), '3.60');
  verifie('combiné : proba = produit', r2.proba.toFixed(2), '0.33');
  verifie('combiné : valeur espérée', r2.ev.toFixed(3), '0.188');
  verifie('combiné : proba inconnue → pas de valeur', CB.evaluerCombine([L('a', 'A – B', 2, 0.55), L('c', 'E – F', 2, null)]).ev, null);
  const props = CB.genererCombines([L('a', 'A – B', 2, 0.55), L('b', 'C – D', 1.8, 0.6), L('c', 'A – B', 3, 0.4), L('d', 'G – H', 1.5, 0.6)]);
  verifie('combiné : jamais deux sélections du même match', props.every(p => new Set(p.legs.map(l => l.match)).size === p.legs.length), true);
  verifie('combiné : seulement des valeurs positives', props.length > 0 && props.every(p => p.ev > 0), true);
  verifie('combiné : aucun combiné sans sélections', CB.htmlCombines({ selections: [] }).includes('Pas de combiné aujourd'), true);

  // ── Pictogrammes, écussons, accueil ──
  const I = await import('../public/js/modules/icones.js');
  verifie('icône : SVG au trait', I.icone('loupe').startsWith('<svg') && I.icone('loupe').includes('currentColor'), true);
  verifie('icône : nom inconnu → rien', I.icone('inconnu'), '');
  verifie('écusson : initiales de deux mots', I.initiales('Paris Saint-Germain'), 'PS');
  verifie('écusson : préfixe juridique ignoré', I.initiales('FC Nantes'), 'NA');
  verifie('écusson : couleur stable', I.ecusson('Lens') === I.ecusson('Lens'), true);
  verifie('écusson : entité HTML ignorée', I.initiales('Brighton &amp; Hove'), 'BH');
  const A = await import('../public/js/modules/accueil.js');
  const prog = [
    { sport: 'Football', sport_key: 'soccer_netherlands_eredivisie', competition: 'Eredivisie', equipe_a: 'Ajax', equipe_b: 'PSV', heure: '18:00', statut: 'NS' },
    { sport: 'Football', sport_key: 'soccer_france_ligue_one', competition: 'Ligue 1', equipe_a: 'Lens', equipe_b: 'Lille', heure: '21:00', statut: 'NS' },
    { sport: 'Football', competition: 'Ligue 1', equipe_a: 'Brest', equipe_b: 'Nantes', heure: '15:00', statut: 'FT', score: '1-1' },
    { sport: 'Soccer', sport_key: 'soccer_italy_serie_a', competition: 'Serie A', equipe_a: 'Torino', equipe_b: 'Lecce', heure: '20:45', statut: 'LIVE', score: '0-0' },
  ];
  const choix = A.matchsAAnalyser(prog);
  verifie('accueil : match terminé écarté', choix.some(m => m.equipe_a === 'Brest'), false);
  verifie('accueil : direct d\'abord, puis grandes ligues', choix.map(m => m.equipe_a).join(','), 'Torino,Lens,Ajax');
  verifie('accueil : index d\'origine conservé', choix[1].index, 1);
  const liste = A.htmlAAnalyser([{ sport: 'Football', sport_key: 'soccer_x', competition: '<x>', equipe_a: '<b>A</b>', equipe_b: 'B', statut: 'NS' }]);
  verifie('accueil : noms échappés', liste.includes('&lt;b&gt;A') && !liste.includes('<b>A'), true);
  verifie('accueil : bouton Analyser', liste.includes('analyserDepuisAccueil(0)'), true);
  const EC0 = await import('../public/js/modules/ecrans.js');
  const hockey = { sport: 'Ice Hockey', competition: 'Czech Extraliga', equipe_a: 'Sparta', equipe_b: 'Slavia', statut: 'NS' };
  verifie('accueil : hockey non proposé à l\'analyse', A.matchsAAnalyser([hockey]).length, 0);
  verifie('accueil : hockey affiché sans bouton', A.ligneMatch({ ...hockey, index: 0 }).includes('bouton-analyser'), false);
  const sansCotes = { ...prog[1], sport_key: null, equipe_a: 'Kiel II' };
  verifie('accueil : foot sans cotes sans bouton', A.ligneMatch({ ...sansCotes, index: 1 }).includes('bouton-analyser'), false);
  verifie('accueil : foot sans cotes non proposé', A.matchsAAnalyser([sansCotes, { ...prog[1], equipe_a: 'Nice' }]).map(m => m.equipe_a).join(','), 'Nice');
  verifie('aujourd\'hui : filtre « À analyser » = matchs cotés', EC0.filtrerJour([sansCotes, prog[1], prog[2]], 'analysables').length, 1);
  verifie('accueil : journée finie expliquée', A.htmlAAnalyser([prog[2]]).includes('Pas de match de football à venir'), true);
  verifie('accueil : values mises en avant', A.htmlUne({ aVenir: 12, valeurs: 2, pronos: 3 }).includes("switchNav('valeurs')"), true);

  // ── Mes paris : rien d'inventé ──
  const PA = await import('../public/js/modules/paris.js');
  const t0 = new Date('2026-10-02T10:00:00Z');
  verifie('pari : cote ≤ 1 refusée', PA.creerPari({ match: 'A – B', pari: '1', cote: 1, mise: 5 }).erreur != null, true);
  verifie('pari : mise manquante refusée', PA.creerPari({ match: 'A – B', pari: '1', cote: 2 }).erreur != null, true);
  verifie('pari : virgule décimale acceptée', PA.creerPari({ match: 'A – B', pari: '1', cote: '2,10', mise: '5' }, t0).pari.cote, 2.1);
  const mk = (r, cote, mise, h) => ({ ...PA.creerPari({ match: 'A – B', pari: 'x', cote, mise }, new Date(`2026-10-0${h}T10:00:00Z`)).pari, resultat: r });
  const lp = [mk('gagne', 2.5, 10, 1), mk('perdu', 1.8, 10, 2), mk('gagne', 2, 5, 3), mk('attente', 3, 4, 4), mk('rembourse', 2, 10, 5)];
  const bp = PA.bilanParis(lp, { bankrollInitiale: 100 });
  verifie('pari : gain net exact', bp.profit, 10);
  verifie('pari : bankroll = départ + gain', bp.bankroll, 110);
  verifie('pari : rendement sur les mises réglées', Math.abs(bp.roi - 10 / 35) < 1e-9, true);
  verifie('pari : en attente compté à part', [bp.attente, bp.enJeu].join(','), '1,4');
  verifie('pari : série la plus récente (remboursé ignoré)', `${bp.serie.n}${bp.serie.sens}`, '1gagne');
  verifie('pari : sans bankroll, aucune bankroll inventée', PA.bilanParis(lp).bankroll, null);
  verifie('pari : courbe chronologique', PA.courbeBankroll(lp, 100).join(','), '100,115,105,110,110');
  verifie('pari : CSV avec en-tête', PA.versCsv(lp).split('\n').length, 6);

  // ── Écrans : Live, Aujourd'hui, compétitions, Victor ──
  const EC = await import('../public/js/modules/ecrans.js');
  const live = EC.htmlLive(prog);
  verifie('live : match en cours affiché', live.includes('Torino') && live.includes('En direct'), true);
  verifie('live : match terminé sans bouton Analyser', live.includes('Terminés aujourd') && !/Brest[\s\S]{0,400}analyserDepuisAccueil\(2\)/.test(live), true);
  verifie('live : aucun direct expliqué', EC.htmlLive([prog[1]]).includes('Aucun match en cours'), true);
  verifie('aujourd\'hui : filtre terminés', EC.filtrerJour(prog, 'termines').length, 1);
  verifie('aujourd\'hui : reporté masqué', EC.filtrerJour([...prog, { ...prog[0], statut: 'OTHER' }], 'tous').length, 4);
  const cs = EC.competitionsConnues(prog, ['Ligue 2']);
  verifie('compétitions : uniquement celles des données + favoris', cs.map(c => c[0]).join('|'), 'Ligue 1|Serie A|Ligue 2|Eredivisie');
  verifie('compétitions : favori marqué', EC.htmlCompetitions(prog, { favoris: ['Ligue 1'] }).includes('compet-choix suivie'), true);
  const vic = EC.htmlVictor({ stats: { global: { total: 10, taux_global: 70 } }, bilan: { victor: { n: 8, rendement: -0.05 } },
    historique: [{ equipe_a: 'A', equipe_b: 'B', pronostic_correct: false, pronostic_principal: 'A gagne', date: '2026-09-30T00:00:00.000Z' }] });
  verifie('victor : rendement réel négatif affiché', vic.includes('−5,0 %'), true);
  verifie('victor : prono perdu listé', vic.includes('vm-res ko'), true);
  const mp = EC.htmlMesParis([], PA.bilanParis([]));
  verifie('mes paris : vide expliqué', mp.includes('Aucun pari enregistré'), true);
}

// ══════════════════════════════════════════════
// NOTATION DES PRONOS DE VICTOR PAR ESPN (secours des divisions inférieures)
// ══════════════════════════════════════════════
{
  const { liguesCandidates } = await import('./espn.js');
  const VS = await import('./valeur-suivi.js');
  verifie('ESPN : titre The Odds API', ['La Liga 2 - Spain', 'Brazil Série B', 'Super League - China', 'Primera División - Argentina', 'Ligue 2 - France']
    .map(c => liguesCandidates(c).join()).join('|'), 'esp.2|bra.2|chn.1|arg.1|fra.2');
  verifie('ESPN : nom API-Football', ['League Two', 'League 1', 'Championship', 'Segunda División'].map(c => liguesCandidates(c).join()).join('|'), 'eng.4|eng.3|eng.2|esp.2');
  verifie('ESPN : étiquette ambiguë → plusieurs ligues', liguesCandidates('Serie B').join(), 'ita.2,bra.2');
  verifie('ESPN : ligue inconnue → rien', liguesCandidates('Ligue imaginaire').length, 0);

  const ev = (idD, nomD, sd, idE, nomE, se) => ({ competitions: [{ status: { type: { completed: true } }, competitors: [
    { homeAway: 'home', team: { id: idD, displayName: nomD }, score: sd },
    { homeAway: 'away', team: { id: idE, displayName: nomE }, score: se }] }] });
  const jeu = {
    'eng.4:20261003': VS.lireScoresEspn({ events: [ev('1', 'Walsall', '2', '2', 'Crawley Town', '2')] }),
    'ita.2:20261010': VS.lireScoresEspn({ events: [ev('5', 'Palermo', '1', '6', 'Bari', '0')] }),
    'bra.2:20261011': VS.lireScoresEspn({ events: [ev('7', 'Avaí', '0', '8', 'Londrina', '3')] }),
  };
  const appels = [];
  const lire = async (ligue, iso) => { appels.push(`${ligue}:${iso}`); return jeu[`${ligue}:${iso.replace(/-/g, '')}`] || []; };
  const s1 = await VS.scoreEspnProno({ equipe_a: 'Walsall', equipe_b: 'Crawley Town', competition: 'League Two', date_iso: '2026-10-03' }, lire);
  verifie('ESPN prono : score trouvé', s1 ? `${s1.butsDom}-${s1.butsExt}` : null, '2-2');
  verifie('ESPN prono : jour et lendemain interrogés', appels.join(), 'eng.4:2026-10-03,eng.4:2026-10-04');
  const s2 = await VS.scoreEspnProno({ equipe_a: 'Avai', equipe_b: 'Londrina', competition: 'Serie B', date_iso: '2026-10-10' }, lire);
  verifie('ESPN prono : match du soir daté du lendemain, ligue ambiguë', s2 ? `${s2.butsDom}-${s2.butsExt}` : null, '0-3');
  verifie('ESPN prono : domicile et extérieur non inversés',
    await VS.scoreEspnProno({ equipe_a: 'Crawley Town', equipe_b: 'Walsall', competition: 'League Two', date_iso: '2026-10-03' }, lire), null);
  verifie('ESPN prono : compétition non couverte → pas de requête', await (async () => { appels.length = 0;
    const r = await VS.scoreEspnProno({ equipe_a: 'A', equipe_b: 'B', competition: 'Ligue imaginaire', date_iso: '2026-10-03' }, lire);
    return r === null && appels.length === 0; })(), true);
}

// ══════════════════════════════════════════════
// ROBUSTESSE : rattrapage des bilans, Groq 413, panne IA
// ══════════════════════════════════════════════
{
  const RC = await import('./recap.js');
  const { maxTokensApres413 } = await import('./core.js');
  const { estPanneIA } = await import('../queues/workerManager.js');
  const r = (iso) => RC.rattrapagesDus(new Date(iso)).join(',');
  verifie('rattrapage : rien avant 10h05 (Paris)', r('2026-10-11T08:04:00Z'), '');
  verifie('rattrapage : bilan de la veille dû après 10h05', r('2026-10-11T08:50:00Z'), 'recap-veille');
  verifie('rattrapage : le lundi, bilan de la semaine aussi', r('2026-10-12T08:50:00Z'), 'recap-veille,semaine');
  verifie('rattrapage : le 1er, bilan du mois (heure d\'hiver)', r('2026-11-01T09:50:00Z'), 'recap-veille,mois');
  verifie('rattrapage : plus rien après 23h', r('2026-10-11T21:10:00Z'), '');

  const msg = '{"error":{"message":"Request too large for model `openai/gpt-oss-120b` in organization `org` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 9500, please reduce your message size"}}';
  verifie('Groq 413 : réponse réduite de l\'excédent', maxTokensApres413(msg, 8000), 6300);
  verifie('Groq 413 : prompt seul trop gros → pas de relance', maxTokensApres413(msg.replace('9500', '15000'), 8000), null);
  verifie('Groq 413 : message illisible → pas de relance', maxTokensApres413('erreur', 8000), null);
  verifie('panne IA reconnue (essai dans 5 min)', estPanneIA(new Error('Tous les moteurs IA ont échoué — gemini: 503')), true);
  verifie('autre erreur : essai rapide', estPanneIA(new Error('timeout base')), false);
}

// ══════════════════════════════════════════════
// MÊME MATCH DANS LES DEUX SENS (Juventus / Celta, 15/10)
// ══════════════════════════════════════════════
{
  const { clePaire, estInverse } = await import('./core.js');
  const { evaluerCode } = await import('./paris.js');
  verifie('paire : même clé quel que soit le sens', clePaire('Juventus', 'Celta Vigo') === clePaire('Celta Vigo', 'Juventus'), true);
  verifie('paire : équipes différentes, clés différentes', clePaire('Juventus', 'Celta Vigo') === clePaire('Juventus', 'Lazio'), false);
  verifie('paire : équipe manquante → pas de clé', clePaire('Juventus', ''), null);
  const reel = { home: 'Celta Vigo', away: 'Juventus', homeGoals: 2, awayGoals: 1 };
  verifie('sens : prono à l\'envers détecté', estInverse('Juventus vs Celta Vigo', reel), true);
  verifie('sens : prono dans le bon sens', estInverse('Celta Vigo vs Juventus', reel), false);
  // Prono « Juventus vs Celta Vigo », victoire Celta = 1X2:AWAY. Celta gagne 2-1 à domicile.
  const inv = estInverse('Juventus vs Celta Vigo', reel);
  const butsA = inv ? reel.awayGoals : reel.homeGoals, butsB = inv ? reel.homeGoals : reel.awayGoals;
  verifie('sens : victoire Celta notée GAGNÉE malgré le prono à l\'envers', evaluerCode('1X2:AWAY', butsA, butsB), true);
  verifie('sens : sans correction, elle aurait été notée perdue', evaluerCode('1X2:AWAY', reel.homeGoals, reel.awayGoals), false);
}

// ══════════════════════════════════════════════
// CALCULATEUR D'OFFRES (FREEBETS) — le résultat doit être le même quel que soit le score
// ══════════════════════════════════════════════
{
  const FB = await import('../public/js/modules/freebets.js');
  const proche = (a, b) => Math.abs(a - b) < 1e-9;
  // Freebet 10 € à 4,00 sur l'extérieur, couverte domicile 1,95 et nul 3,60.
  const f = FB.convertirFreebet({ montant: 10, coteJouee: 4, cotesCouverture: [1.95, 3.6] });
  const S = f.couvertures, tot = S[0] + S[1];
  verifie('freebet : gain si l\'issue jouée passe', proche(10 * 3 - tot, f.gain), true);
  verifie('freebet : gain si la couverture 1 passe', proche(S[0] * 1.95 - tot, f.gain), true);
  verifie('freebet : gain si la couverture 2 passe', proche(S[1] * 3.6 - tot, f.gain), true);
  verifie('freebet : conversion plausible (≈ 63 %)', Math.round(f.taux * 100), 63);
  // Lay sur une bourse à 4,20, commission 5 %.
  const l = FB.convertirFreebetLay({ montant: 10, coteJouee: 4, coteLay: 4.2, commission: 0.05 });
  verifie('lay : gain si l\'issue passe (freebet gagne, lay perd)', proche(30 - l.miseLay * 3.2, l.gain), true);
  verifie('lay : gain si l\'issue perd (lay gagne, commission)', proche(l.miseLay * 0.95, l.gain), true);
  // Pari remboursé : mise 20 € à 3,00, couverture 1,40 et 6,00, freebet reconvertie à 70 %.
  const r = FB.pariRembourse({ mise: 20, coteJouee: 3, cotesCouverture: [1.4, 6], tauxFreebet: 0.7 });
  const Sr = r.couvertures, totR = Sr[0] + Sr[1];
  verifie('remboursé : issue jouée gagne', proche(20 * 2 - totR, r.gain), true);
  verifie('remboursé : couverture gagne, freebet reçue', proche(Sr[0] * 1.4 - totR - 20 + 0.7 * 20, r.gain), true);
  // Pari qualificatif : coût faible et identique partout.
  const q = FB.pariQualificatif({ mise: 10, coteJouee: 2.0, cotesCouverture: [1.9] });
  verifie('qualificatif : identique des deux côtés', proche(10 * 1.0 - q.couvertures[0], q.gain) && proche(q.couvertures[0] * 0.9 - 10, q.gain), true);
  verifie('qualificatif : coût de l\'ordre de 2 %', q.gain < 0 && q.gain > -1, true);
  verifie('freebet : saisie invalide → rien', FB.convertirFreebet({ montant: 10, coteJouee: 4, cotesCouverture: ['abc'] }), null);
  verifie('champs : virgule acceptée', FB.calculerDepuisChamps('freebet', { montant: '10', cote: '4', couverture: '1,5 ; 4,2' }).r?.couvertures.length, 2);
  verifie('html : résultat lisible', FB.htmlResultatFreebet(f, { cotesCouverture: [1.95, 3.6] }).includes('Résultat garanti'), true);
  verifie('html : rappel un seul compte', FB.htmlFreebets().includes('Un seul compte par personne'), true);
}

// ══════════════════════════════════════════════
// CONFIRMATION PAR LE MARCHÉ LE PLUS PRÉCIS (mesure parallèle, 02/12)
// ══════════════════════════════════════════════
{
  const { probaSharp, detecterValeursMarche } = await import('./valeur.js');
  const { agregerEvenement } = await import('./odds.js');
  const ev = { home_team: 'Lens', away_team: 'Lille', bookmakers: [
    { title: 'Pinnacle', markets: [{ key: 'h2h', outcomes: [{ name: 'Lens', price: 2.10 }, { name: 'Lille', price: 3.60 }, { name: 'Draw', price: 3.40 }] }] },
    { title: 'Betfair', markets: [{ key: 'h2h', outcomes: [{ name: 'Lens', price: 2.14 }, { name: 'Lille', price: 3.70 }, { name: 'Draw', price: 3.50 }] }] },
    { title: 'Unibet', markets: [{ key: 'h2h', outcomes: [{ name: 'Lens', price: 2.30 }, { name: 'Lille', price: 3.20 }, { name: 'Draw', price: 3.20 }] }] },
  ] };
  const agr = agregerEvenement(ev);
  verifie('sharp : marchés de Pinnacle et Betfair gardés', Object.keys(agr.sharps).sort().join(), 'Betfair,Pinnacle');
  verifie('sharp : Unibet n\'est pas une référence', 'Unibet' in agr.sharps, false);
  const ps = probaSharp(agr.sharps, '1X2:HOME');
  verifie('sharp : Pinnacle d\'abord', ps?.source, 'Pinnacle');
  verifie('sharp : probabilité sans marge', ps.proba > 0.45 && ps.proba < 1 / 2.10, true);
  verifie('sharp : Betfair si pas de Pinnacle', probaSharp({ Betfair: agr.sharps.Betfair }, '1X2:HOME')?.source, 'Betfair');
  verifie('sharp : marché incomplet → rien', probaSharp({ Pinnacle: { '1X2:HOME': 2.1 } }, '1X2:HOME'), null);
  verifie('sharp : over/under', probaSharp({ Pinnacle: { 'OU:OVER:2.5': 1.9, 'OU:UNDER:2.5': 1.95 } }, 'OU:UNDER:2.5')?.proba < 0.5, true);
  // Le signal porte la mesure, sans filtrer par défaut.
  const cotes = { marches: { '1X2:HOME': 2.20, '1X2:DRAW': 3.30, '1X2:AWAY': 3.40 }, bookmakers: 9,
    meilleures: { '1X2:HOME': { cote: 2.45, nette: 2.45, bookmaker: 'Unibet' } }, sharps: agr.sharps };
  const fx = [{ fixtureId: 'e1', home: 'Lens', away: 'Lille' }];
  const sig = detecterValeursMarche(fx, new Map([['e1', cotes]]), { seuil: 0.02 });
  verifie('sharp : avantage sharp mesuré sur le signal', sig[0]?.sourceSharp === 'Pinnacle' && Number.isFinite(sig[0]?.avantageSharp), true);
  // Pinnacle donne Lens à 2,80 : à 2,45, le pari est SOUS son juste prix.
  const contredit = { ...cotes, sharps: { Pinnacle: { '1X2:HOME': 2.80, '1X2:DRAW': 3.30, '1X2:AWAY': 2.60 } } };
  verifie('sharp : contredit, publié quand même par défaut', detecterValeursMarche(fx, new Map([['e1', contredit]]), { seuil: 0.02 }).length, 1);
  verifie('sharp : contredit, écarté avec la confirmation', detecterValeursMarche(fx, new Map([['e1', contredit]]), { seuil: 0.02, confirmation: true }).length, 0);
  verifie('sharp : sans référence, la confirmation ne bloque pas', detecterValeursMarche(fx, new Map([['e1', { ...cotes, sharps: {} }]]), { seuil: 0.02, confirmation: true }).length, 1);
}

// ══════════════════════════════════════════════
// PRIX DU MARCHÉ ENREGISTRÉ AVEC CHAQUE PRONO (migration 016)
// ══════════════════════════════════════════════
{
  const { prixMarcheAEnregistrer } = await import('./core.js');
  const px = prixMarcheAEnregistrer({ proba_juste: 0.6, cote_juste: 1.67, cote_estimee: 1.80, cote_confirmee: true,
    value_calculee: 0.08, cote_max: 1.80, bookmaker_max: 'Unibet' });
  verifie('prix marché : chance juste gardée', px.proba_juste, 0.6);
  verifie('prix marché : marge de la règle du marché', px.valeur, 0.08);
  verifie('prix marché : meilleure cote et bookmaker', `${px.cote_affichee} ${px.bookmaker}`, '1.8 Unibet');
  verifie('prix marché : marge recalculée sans règle', prixMarcheAEnregistrer({ proba_juste: 0.5, cote_estimee: 2.1 }).valeur, 0.05);
  verifie('prix marché : cote estimée par l\'IA → pas de marge', prixMarcheAEnregistrer({ proba_juste: 0.5, cote_estimee: 2.1, cote_confirmee: false }).valeur, null);
  verifie('prix marché : juste prix déduit de la chance', prixMarcheAEnregistrer({ proba_juste: 0.4 }).cote_juste, 2.5);
  verifie('prix marché : sans chance juste → rien', prixMarcheAEnregistrer({ cote_estimee: 1.8 }), null);
}

// ══════════════════════════════════════════════
// MISE À GAIN CONSTANT ET PARI PHARE (02/12)
// ══════════════════════════════════════════════
{
  const M = await import('../public/js/modules/mise.js');
  verifie('mise : cote 1,50 → 2 %', M.texteMise(1.5), '2 %');
  verifie('mise : cote 3,00 → 0,5 %', M.texteMise(3), '0,5 %');
  verifie('mise : cote 1,30 → 3,3 %', M.texteMise(1.3), '3,3 %');
  verifie('mise : plafond 5 %', M.texteMise(1.1), '5 %');
  verifie('mise : cote absente → rien', M.texteMise(null), '');
  verifie('mise : phrase', M.phraseMise(2), 'Mise conseillée : 1 % de ta bankroll (pour viser +1 %)');
  verifie('phare : domicile à 1,85', M.estPariPhare('1X2:HOME', 1.85), true);
  verifie('phare : domicile à 2,00 exclu', M.estPariPhare('1X2:HOME', 2.0), false);
  verifie('phare : extérieur exclu', M.estPariPhare('1X2:AWAY', 1.6), false);
  verifie('phare : plus de buts exclu', M.estPariPhare('OU:OVER:2.5', 1.6), false);
  const { texteBilan, ligneValeur } = await import('../bot/telegram.js');
  const tb = texteBilan({ victor: { n: 3, gagnes: 2, rendement: 0.1, phare: { n: 2, gagnes: 2, taux: 1, attendu: 0.6, rendement: 0.7 } } });
  verifie('bilan : section pari phare', tb.includes('Pari phare') && tb.includes('Victoire à domicile, cote sous 2,00'), true);
  const lv = ligneValeur({ equipe_a: 'A', equipe_b: 'B', libelle: 'Victoire A', coteJuste: 1.9, cote: 2.0, bookmaker: 'Unibet', avantage: 0.05 });
  verifie('value Telegram : mise conseillée', lv.includes('Mise conseillée : 1 % de ta bankroll'), true);
}

// ══════════════════════════════════════════════
// SYSTÈMES DE PARIS REJOUÉS (02/12)
// ══════════════════════════════════════════════
{
  const SY = await import('./systemes.js');
  const p = (date, gagne, cote, extra = {}) => ({ date, gagne, cote, ...extra });
  const b = SY.bilanFixe([p('d1', true, 2), p('d2', false, 2), p('d3', false, 2), p('d4', true, 3)]);
  verifie('systèmes : profit à mise fixe', b.profit, 1);
  verifie('systèmes : rendement', b.roi, 0.25);
  verifie('systèmes : pire creux', b.plusBas, -2);
  verifie('systèmes : réussite prévue par les cotes', Math.round(b.attendu * 1000), Math.round((0.5 * 3 + 1 / 3) / 4 * 1000));
  verifie('systèmes : aucun pari', SY.bilanFixe([]).roi, null);
  // Martingale : 1, 2, 4 perdus puis 8 gagné à cote 2 → +1 net.
  const mg = SY.rejouer([p('a', false, 2), p('b', false, 2), p('c', false, 2), p('d', true, 2)], SY.MISES.martingale);
  verifie('systèmes : martingale double après perte', mg.plusGrosseMise, 8);
  verifie('systèmes : martingale, gain net', mg.profit, 1);
  verifie('systèmes : gain constant', SY.rejouer([p('a', true, 3)], SY.MISES.gainConstant).profit, 1);
  verifie('systèmes : Kelly sans avantage → aucune mise', SY.MISES.kellyQuart({ p: { proba_juste: 0.5, cote: 2 }, bankroll: 100 }), 0);
  verifie('systèmes : Kelly plafonné à 3 %', SY.MISES.kellyQuart({ p: { proba_juste: 0.9, cote: 3 }, bankroll: 100 }), 3);
  verifie('systèmes : ruine arrête le rejeu', SY.rejouer([p('a', false, 2), p('b', true, 2)], () => 200).ruine, true);
  // Apprentissage : un segment n'est joué qu'après avoir gagné AVANT, jamais le jour même.
  const hist = [];
  for (let i = 0; i < 16; i++) hist.push(p(`j${String(i).padStart(2, '0')}`, true, 2, { k: 'A' }));
  hist.push(p('j16', true, 2, { k: 'A' }), p('j16', true, 2, { k: 'B' }));
  const joues = SY.apprentissage(hist, x => x.k);
  verifie('apprentissage : rien avant 15 paris connus', joues.filter(x => x.date < 'j15').length, 0);
  verifie('apprentissage : segment gagnant joué ensuite', joues.some(x => x.date === 'j16' && x.k === 'A'), true);
  verifie('apprentissage : segment inconnu non joué', joues.some(x => x.k === 'B'), false);
  const memeJour = SY.apprentissage(Array.from({ length: 20 }, () => p('x', true, 2, { k: 'A' })), x => x.k);
  verifie('apprentissage : un jour ne s\'éclaire pas lui-même', memeJour.length, 0);
  // Découpe : jamais au milieu d'une journée.
  const dec = SY.decouper([p('a', 1, 2), p('b', 1, 2), p('b', 1, 2), p('c', 1, 2), p('d', 1, 2)], 0.4);
  verifie('découpe : coupe entre deux jours', dec.test[0].date, 'c');
  const cj = SY.choisirPuisJuger([...Array(30)].map((_, i) => p(`d${String(i).padStart(2, '0')}`, i % 2 === 0, 2.1, { f: i % 3 })),
    [{ nom: 'tout', garde: () => true }, { nom: 'f0', garde: x => x.f === 0 }], { min: 5 });
  verifie('choix puis test : un meilleur filtre désigné', ['tout', 'f0'].includes(cj.meilleur?.nom), true);
}

// ══════════════════════════════════════════════
// MÊME MATCH SOUS DEUX NOMS (Norwich City / Norwich, 21/11)
// ══════════════════════════════════════════════
{
  const { dejaPublie, noterPublie } = await import('./core.js');
  const pub = [];
  noterPublie(pub, 'Norwich City', 'Cardiff City');
  noterPublie(pub, 'Manchester City', 'Arsenal');
  verifie('doublon : même libellé → exact, mise à jour permise', JSON.stringify(dejaPublie(pub, 'Norwich City', 'Cardiff City')), JSON.stringify({ sens: 'meme', exact: true, libelle: 'Norwich City vs Cardiff City' }));
  verifie('doublon : « Norwich vs Cardiff » reconnu', dejaPublie(pub, 'Norwich', 'Cardiff')?.exact, false);
  verifie('doublon : « Norwich vs Cardiff » cite le prono existant', dejaPublie(pub, 'Norwich', 'Cardiff')?.libelle, 'Norwich City vs Cardiff City');
  verifie('doublon : autre nom ET autre sens → inverse', dejaPublie(pub, 'Cardiff', 'Norwich')?.sens, 'inverse');
  verifie('doublon : sens inverse exact → inverse', dejaPublie(pub, 'Cardiff City', 'Norwich City')?.sens, 'inverse');
  verifie('doublon : Manchester United n\'est pas Manchester City', dejaPublie(pub, 'Manchester United', 'Arsenal'), null);
  verifie('doublon : une seule équipe commune → pas un doublon', dejaPublie(pub, 'Norwich City', 'Watford'), null);
  verifie('doublon : accents et casse ignorés', dejaPublie(pub, 'norwich city', 'CARDIFF CITY')?.exact, true);
  verifie('doublon : équipe manquante → rien', dejaPublie(pub, 'Norwich City', ''), null);
}

// ══════════════════════════════════════════════
// BILAN PAR TYPE DE PARI ET PAR COTE
// ══════════════════════════════════════════════
{
  const VS = await import('./valeur-suivi.js');
  const { texteBilan } = await import('../bot/telegram.js');
  const EC = await import('../public/js/modules/ecrans.js');
  verifie('famille : victoire', [VS.familleProno('1X2:HOME'), VS.familleProno('1X2:AWAY')].join(), 'Victoire,Victoire');
  verifie('famille : buts', [VS.familleProno('OU:OVER:2.5'), VS.familleProno('OU:UNDER:2.5')].join(), 'Plus de buts,Moins de buts');
  verifie('famille : inconnue', VS.familleProno(null), 'Autre');
  verifie('tranche de cote : bornes', [1.39, 1.40, 1.99, 2.00].map(c => VS.trancheCote(c).cle).join(), 'tres-basse,basse,moyenne,haute');
  const rows = [
    { gagne: true, cote: '1.50', pari_code: 'OU:OVER:2.5' }, { gagne: true, cote: '1.45', pari_code: 'OU:OVER:2.5' },
    { gagne: false, cote: '1.80', pari_code: 'OU:UNDER:2.5' }, { gagne: true, cote: '2.10', pari_code: '1X2:AWAY' },
  ];
  const types = VS.bilanParType(rows);
  verifie('par type : du plus joué au moins joué', types.map(b => `${b.libelle}:${b.n}`).join(), 'Plus de buts:2,Moins de buts:1,Victoire:1');
  verifie('par type : rendement des « moins de buts »', types[1].rendement, -1);
  verifie('par cote : tranches vides retirées', VS.bilanParCote(rows).map(b => `${b.libelle}:${b.n}`).join('|'), '1,40 à 1,69:2|1,70 à 1,99:1|2,00 et plus:1');
  const per = VS.bilanParPeriodes(rows.map(r => ({ ...r, date: '2026-10-28' })), new Date('2026-10-29T12:00:00Z'));
  const tb = texteBilan({ victor: { ...VS.resumerFiabilite(rows), periodes: per, types, cotes: VS.bilanParCote(rows) } });
  verifie('/bilan : par type de pari', tb.includes('Par type de pari') && tb.includes('Moins de buts : 1 paris'), true);
  verifie('/bilan : par cote', tb.includes('Cote 2,00 et plus'), true);
  const hf = EC.htmlFiabilite({ ...VS.resumerFiabilite(rows), periodes: per, mois: [], types, cotes: VS.bilanParCote(rows) });
  verifie('écran Victor : tableaux par type et par cote', hf.includes('Par type de pari') && hf.includes('Cote 1,40 à 1,69'), true);
}

// ══════════════════════════════════════════════
// RÈGLE DU MARCHÉ (29/10) : meilleure cote nette, juste prix, commission
// ══════════════════════════════════════════════
{
  const { commissionDe, coteNette } = await import('./commission.js');
  const { agregerEvenement } = await import('./odds.js');
  const { detecterValeursMarche } = await import('./valeur.js');
  const { regleDuMarche, MOINS_DE_BUTS_SUSPENDUS } = await import('./core.js');
  const { mentionCommission } = await import('../bot/telegram.js');
  const { selectionsDuJour } = await import('./combines.js');
  const proche = (a, b, e = 1e-9) => Math.abs(a - b) < e;

  verifie('commission : Betfair 5 %', commissionDe('Betfair'), 0.05);
  verifie('commission : Matchbook 2 %', commissionDe('Matchbook'), 0.02);
  verifie('commission : Betfair Sportsbook, aucune', commissionDe('Betfair Sportsbook'), 0);
  verifie('commission : bookmaker classique, aucune', commissionDe('Unibet'), 0);
  verifie('cote nette : 3,00 chez Betfair = 2,90', proche(coteNette(3, 'Betfair'), 2.9), true);
  verifie('cote nette : inchangée ailleurs', coteNette(2.5, 'Winamax'), 2.5);
  verifie('mention : bourse de paris', mentionCommission(3, 'Betfair'), ' (2.90 après commission)');
  verifie('mention : bookmaker classique', mentionCommission(3, 'Unibet'), '');

  const evt = { home_team: 'Lens', away_team: 'Lille', bookmakers: [
    { title: 'Betfair', markets: [{ key: 'h2h', outcomes: [{ name: 'Lens', price: 3.00 }, { name: 'Lille', price: 2.5 }, { name: 'Draw', price: 3.2 }] }] },
    { title: 'Unibet', markets: [{ key: 'h2h', outcomes: [{ name: 'Lens', price: 2.95 }, { name: 'Lille', price: 2.4 }, { name: 'Draw', price: 3.1 }] }] },
  ] };
  const agr = agregerEvenement(evt);
  verifie('meilleure cote : classée sur la cote nette (2,95 Unibet > 3,00 Betfair)', agr.meilleures['1X2:HOME'].bookmaker, 'Unibet');
  verifie('meilleure cote : une bourse n\'est jamais candidate (2,50 Betfair écarté, 2,40 Unibet)', agr.meilleures['1X2:AWAY'].bookmaker, 'Unibet');
  verifie('meilleure cote : nette = affichée hors bourse', agr.meilleures['1X2:AWAY'].nette, 2.4);

  const marches = { '1X2:HOME': 2.00, '1X2:DRAW': 3.50, '1X2:AWAY': 4.00, 'OU:OVER:2.5': 1.90, 'OU:UNDER:2.5': 2.00 };
  const fx = [{ fixtureId: 'e1', home: 'Lens', away: 'Lille' }];
  const surBourse = { marches, bookmakers: 9, meilleures: { '1X2:HOME': { cote: 2.12, nette: coteNette(2.12, 'Betfair'), bookmaker: 'Betfair' } } };
  const sansCommission = { marches, bookmakers: 9, meilleures: { '1X2:HOME': { cote: 2.12, nette: 2.12, bookmaker: 'Betclic' } } };
  verifie('value : la commission peut l\'annuler', detecterValeursMarche(fx, new Map([['e1', surBourse]]), { seuil: 0.02 }).length, 0);
  verifie('value : même cote sans commission, signal', detecterValeursMarche(fx, new Map([['e1', sansCommission]]), { seuil: 0.02 }).length, 1);

  const bon = regleDuMarche({ pari_code: '1X2:HOME' }, sansCommission);
  verifie('règle du marché : au-dessus du juste prix, publié', bon.ok, true);
  verifie('règle du marché : cote notée = cote touchée', bon.cote, 2.12);
  verifie('règle du marché : bookmaker indiqué', bon.bookmaker, 'Betclic');
  const juste = regleDuMarche({ pari_code: '1X2:HOME' }, { marches, bookmakers: 9, meilleures: { '1X2:HOME': { cote: 2.00, nette: 2.00, bookmaker: 'X' } } });
  verifie('règle du marché : à la cote moyenne, rejeté', juste.ok, false);
  verifie('règle du marché : motif lisible', /sous le juste prix/.test(juste.motif), true);
  verifie('règle du marché : sans consensus, rejeté', regleDuMarche({ pari_code: '1X2:HOME' }, { ...sansCommission, bookmakers: 3 }).ok, false);
  verifie('règle du marché : ligne sans cote, rejeté', regleDuMarche({ pari_code: 'OU:OVER:2.5' }, sansCommission).ok, false);

  verifie('moins de buts suspendus par défaut', MOINS_DE_BUTS_SUSPENDUS, true);
  verifie('validation : « moins de 2,5 buts » rejeté', validerEvent(ev({ pari_code: 'OU:UNDER:2.5', pronostic_principal: 'Moins de 2.5 buts' }), cles)
    .some(m => /suspendus/.test(m)), true);
  verifie('validation : « plus de 2,5 buts » accepté', validerEvent(ev({ pari_code: 'OU:OVER:2.5', pronostic_principal: 'Plus de 2.5 buts' }), cles)
    .some(m => /suspendus/.test(m)), false);
  verifie('validation : confiance « Moyenne » rejetée', validerEvent(ev({ confiance: 'Moyenne' }), cles).some(m => /confiance/.test(m)), true);

  const sel = selectionsDuJour({ valeurs: [{ id: 1, match: 'A vs B', pari_code: '1X2:HOME', cote: 3, bookmaker: 'Betfair', proba_juste: 0.36 }] });
  verifie('combinés : cote nette d\'une value sur bourse', sel[0]?.cote, 2.9);
}

// ══════════════════════════════════════════════
// PUBLIC MONDIAL : juste prix d'abord, prévention multi-pays
// ══════════════════════════════════════════════
{
  const PR = await import('../public/js/modules/prevention.js');
  const { ligneValeur, AVERTISSEMENT_VALEURS } = await import('../bot/telegram.js');
  const VA = await import('../public/js/modules/valeurs.js');
  verifie('prévention : plusieurs pays', ['France', 'Belgique', 'Québec', 'Royaume-Uni', 'États-Unis'].every(p => PR.MENTION_PREVENTION.includes(p)), true);
  verifie('prévention : âge selon le pays', /18 ans, 21 dans certains pays/.test(PR.MENTION_PREVENTION), true);
  const lv = ligneValeur({ equipe_a: 'Lens', equipe_b: 'Lille', libelle: 'Victoire Lens', cote: 2.3, bookmaker: '1xBet', coteJuste: 2.1, avantage: 0.095 });
  verifie('value : le juste prix avant la meilleure cote', lv.indexOf('à jouer au-dessus de 2.10') >= 0 && lv.indexOf('à jouer au-dessus') < lv.indexOf('Meilleure cote vue'), true);
  verifie('value : jamais « chez » le bookmaker de la meilleure cote', /chez 1xBet/.test(lv), false);
  verifie('value : bookmaker autorisé dans son pays', lv.includes('autorisé dans ton pays'), true);
  verifie('value : avantage réel présenté comme non prouvé', /pas encore prouvé/.test(AVERTISSEMENT_VALEURS), true);
  const carte = VA.carteValeur({ match: 'Lens vs Lille', equipe_a: 'Lens', equipe_b: 'Lille', cote: 2.3, proba_juste: 0.476, bookmaker: '1xBet', avantage: 0.095 });
  verifie('écran values : juste prix et bookmaker autorisé', carte.includes('À jouer au-dessus de <b>2.10</b>') && carte.includes('autorisé dans ton pays'), true);
  verifie('écran values : plus d\'avantage présenté comme prouvé', /pas encore prouvé/.test(VA.htmlEcranValeurs({ valeurs: { aujourdhui: [] } })), true);
}

// ══════════════════════════════════════════════
// FIABILITÉ DE VICTOR DANS LE TEMPS — semaine, mois, 6 mois, année
// ══════════════════════════════════════════════
{
  const VS = await import('./valeur-suivi.js');
  const RC = await import('./recap.js');
  const { texteBilanPeriode, texteBilan } = await import('../bot/telegram.js');
  const EC = await import('../public/js/modules/ecrans.js');
  const maintenant = new Date('2026-10-05T08:00:00Z');            // lundi 5 octobre, Paris
  const rows = [
    { date: '2025-09-20', gagne: true, cote: '2.00' },             // plus d'un an : seulement dans le total
    { date: '2026-03-10', gagne: false, cote: '1.80' },            // 7 mois : dans l'année, pas dans les 6 mois
    { date: '2026-09-10', gagne: true, cote: '1.50' },             // 30 jours
    { date: '2026-09-22', gagne: false, cote: '2.00' },            // semaine d'avant
    { date: '2026-09-29', gagne: true, cote: '2.50' },             // semaine écoulée
    { date: '2026-10-04', gagne: false, cote: '2.00' },            // semaine écoulée (dimanche)
    { date: '2026-10-04', gagne: null, cote: '2.00' },             // pas noté : ignoré
  ];
  const f = VS.resumerFiabilite(rows.slice(4, 6));
  verifie('fiabilité : réussite', f.taux, 0.5);
  verifie('fiabilité : ce que prévoyaient les cotes', Number(f.attendu.toFixed(4)), 0.45);
  verifie('fiabilité : rendement à mise fixe', Number(f.rendement.toFixed(4)), 0.25);
  verifie('fiabilité : vide', VS.resumerFiabilite([]).taux, null);
  const per = VS.bilanParPeriodes(rows, maintenant);
  verifie('périodes : 7 derniers jours', per.semaine.n, 2);
  verifie('périodes : 30 derniers jours', per.mois.n, 4);
  verifie('périodes : 6 derniers mois', per.sixMois.n, 4);
  verifie('périodes : 12 derniers mois', per.annee.n, 5);
  verifie('périodes : depuis le début', per.total.n, 6);
  const evo = VS.evolutionMensuelle(rows, maintenant);
  verifie('mois par mois : 12 mois, le mois en cours en dernier', [evo.length, evo[11].mois, evo[0].mois].join(','), '12,2026-10,2025-11');
  verifie('mois par mois : septembre', evo[10].n, 3);
  verifie('mois par mois : mois sans pari', evo[1].n, 0);

  verifie('semaine écoulée : lundi → du lundi au dimanche', JSON.stringify(RC.bornesPeriode('semaine', maintenant)),
    JSON.stringify({ type: 'semaine', debut: '2026-09-28', fin: '2026-10-04', precedent: { debut: '2026-09-21', fin: '2026-09-27' } }));
  verifie('semaine écoulée : un dimanche, la semaine en cours ne compte pas', RC.bornesPeriode('semaine', new Date('2026-10-04T08:00:00Z')).fin, '2026-09-27');
  verifie('mois écoulé : janvier → décembre de l\'année d\'avant', JSON.stringify(RC.bornesPeriode('mois', new Date('2026-01-01T09:00:00Z'))),
    JSON.stringify({ type: 'mois', debut: '2025-12-01', fin: '2025-12-31', precedent: { debut: '2025-11-01', fin: '2025-11-30' } }));
  verifie('mois écoulé : février', RC.bornesPeriode('mois', new Date('2026-03-01T09:00:00Z')).fin, '2026-02-28');

  const b = RC.bornesPeriode('semaine', maintenant);
  const ds = { ...b, courant: VS.bilanEntre(rows, b.debut, b.fin), avant: VS.bilanEntre(rows, b.precedent.debut, b.precedent.fin), periodes: per };
  const ts = texteBilanPeriode(ds);
  verifie('message semaine : titre et dates', ts.includes('BILAN DE LA SEMAINE') && ts.includes('du 28/09 au 04/10'), true);
  verifie('message semaine : réussite et cotes', ts.includes('Réussite *50 %*') && ts.includes('prévoyaient 45 %'), true);
  verifie('message semaine : comparé à la semaine d\'avant', ts.includes('↗️ Mieux') && ts.includes('−100.0 %'), true);
  verifie('message semaine : fiabilité dans la durée', ['30 derniers jours', '6 derniers mois', '12 derniers mois', 'Depuis le début'].every(x => ts.includes(x)), true);
  verifie('message semaine : petit échantillon signalé', ts.includes('Moins de 30 paris'), true);
  verifie('message semaine : perdant dit tel quel', texteBilanPeriode({ ...ds, courant: VS.resumerFiabilite([rows[3]]) }).includes('Les bookmakers ont eu raison'), true);
  const tm = texteBilanPeriode({ ...RC.bornesPeriode('mois', maintenant), courant: per.mois, avant: VS.resumerFiabilite([]), periodes: per });
  verifie('message mois : nom du mois', tm.includes('BILAN DU MOIS') && tm.includes('septembre 2026'), true);
  verifie('message mois : sans mois d\'avant, pas de comparaison', tm.includes('que le mois d'), false);
  verifie('/bilan : fiabilité par période', texteBilan({ victor: { ...VS.resumerFiabilite(rows), periodes: per } }).includes('7 derniers jours : 2 paris'), true);

  const hf = EC.htmlFiabilite({ ...VS.resumerFiabilite(rows), periodes: per, mois: evo });
  verifie('écran Victor : 5 périodes', (hf.match(/fi-periode/g) || []).length, 5);
  verifie('écran Victor : petit échantillon grisé', hf.includes('fi-ligne maigre'), true);
  verifie('écran Victor : mois par mois depuis le premier noté (mars → octobre)', (hf.match(/class="fi-col/g) || []).length, 8);
  verifie('écran Victor : rien sans pari noté', EC.htmlFiabilite({ n: 0, periodes: VS.bilanParPeriodes([], maintenant) }), '');
}

// ══════════════════════════════════════════════
console.log(`\n${'═'.repeat(46)}`);
if (ko === 0) {
  console.log(`✅ ${ok} test(s) passé(s), 0 échec`);
} else {
  console.log(`❌ ${ok} passé(s), ${ko} ÉCHEC(S) :\n`);
  echecs.forEach(e => console.log(`   • ${e}`));
}
console.log('═'.repeat(46));

process.exit(ko > 0 ? 1 : 0);