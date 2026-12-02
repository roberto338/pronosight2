// ══════════════════════════════════════════════
// victor/odds.js — Cotes réelles des bookmakers
//
// Jusqu'ici, la « value » était AFFIRMÉE par le LLM : Victor estimait
// lui-même une cote, puis jugeait si sa propre estimation était mal
// pricée. Raisonnement circulaire, donc sans valeur.
//
// Ici la value devient une SOUSTRACTION :
//     value = (probabilité estimée × cote réelle) − 1
// Le modèle ne fournit que la probabilité. La cote vient du marché.
// Le verdict est calculé en code, pas déclaré par l'IA.
//
// Source : The Odds API — 500 crédits/mois en gratuit.
// Coût : 1 crédit par marché et par région et par requête.
//        markets=h2h,totals & regions=eu  →  2 crédits par compétition.
// ══════════════════════════════════════════════

import { fetchWithTimeout, normalizeTeam, heureParis } from './sources.js';
import { noterQuota, victorPeutAcheter, noterAchatVictor } from './quota-cotes.js';
import { coteNette, commissionDe } from './commission.js';

// Les bourses de paris (Betfair, Matchbook…) ne sont PAS des candidates à la
// « meilleure cote ». Mesuré le 29/10 face à la clôture Betfair : les values
// trouvées sur une bourse perdaient 4 à 6 % (36 values), celles des
// bookmakers classiques gagnaient environ 1 % (14). Une bourse est le marché
// le plus juste : quand elle paie plus que la moyenne des bookmakers, c'est
// la moyenne qui se trompe, pas elle. VALEURS_AVEC_BOURSES=1 les réadmet.
export const BOURSES_CANDIDATES = process.env.VALEURS_AVEC_BOURSES === '1';

const ODDS_KEY = process.env.ODDS_API_KEY;

// Plafond de compétitions interrogées par exécution — garde-fou de quota.
const MAX_COMPETS = Number(process.env.ODDS_MAX_COMPETS || 6);

// ── Cache court des cotes ────────────────────────────────────────
// Chaque compétition interrogée coûte 2 crédits, et le palier gratuit
// n'en donne que 500 par mois. Or les mêmes cotes étaient repayées
// plusieurs fois par jour :
//   · une reprise de job refait tout le pipeline. Les 24 et 25/08, les
//     jobs value ont échoué au 1er essai (moteurs IA indisponibles) et
//     la reprise a repayé l'intégralité des cotes.
//   · un déclenchement manuel juste après un cron paie une 2e fois.
// Au 25/08 : 380 crédits consommés sur 500, soit ~15/jour.
//
// 6 heures — révisé le 31/08. Une fenêtre de 20 minutes ne couvrait que
// les reprises ; les analyses de 7h et de 13h repayaient chacune leurs
// cotes, soit ~20 crédits par jour, 600 par mois pour un palier qui en
// donne 500. Le gratuit ne peut structurellement pas tenir deux analyses
// quotidiennes. Au 31/08 il ne restait que 28 crédits.
//
// Ce que ça coûte : l'analyse de 13h travaille sur les cotes du matin.
// Sur des matchs du soir en grands championnats elles bougent peu, et le
// seuil de rejet est `value > 0` — une dérive marginale inverse rarement
// le signe. Ce que ça évite : ne plus avoir de cotes du tout, auquel cas
// Victor ne peut plus rien arbitrer et ne publie rien.
// À ramener à 20 min le jour où le palier payant est pris.
const CACHE_COTES_MS = Number(process.env.ODDS_CACHE_MS || 6 * 60 * 60 * 1000);
// regions=eu (1) × markets=h2h,totals (2) — la facturation est au produit
// des deux, pas à la requête.
const CREDITS_PAR_COMPET = 2;
const _cacheCotes = new Map();   // sportKey → { evenements, expire }

/** Vide le cache — réservé aux tests. */
export function cacheVider() { _cacheCotes.clear(); }

export function cacheLire(sport) {
  const e = _cacheCotes.get(sport);
  if (!e || Date.now() > e.expire) return null;
  return e.evenements;
}

// Cotes plus anciennes que le cache, gardées pour le jour où le budget de
// crédits ne permet pas de les racheter (victor/quota-cotes.js).
const PERIME_MAX_MS = 24 * 3600_000;
export function cacheLirePerime(sport) {
  const e = _cacheCotes.get(sport);
  if (!e || Date.now() > e.expire - CACHE_COTES_MS + PERIME_MAX_MS) return null;
  return e.evenements;
}

/** Toutes les cotes encore fraîches du cache : [{ sport, evenements }]. Aucun appel réseau. */
export function cachesActifs() {
  const out = [];
  for (const sport of [..._cacheCotes.keys()]) {
    const evenements = cacheLire(sport);
    if (evenements) out.push({ sport, evenements });
  }
  return out;
}

export function cacheEcrire(sport, evenements) {
  _cacheCotes.set(sport, { evenements, expire: Date.now() + CACHE_COTES_MS });
}

// Codes football-data → clés de sport The Odds API
const SPORT_KEYS = {
  PL:  'soccer_epl',
  ELC: 'soccer_efl_champ',
  FL1: 'soccer_france_ligue_one',
  PD:  'soccer_spain_la_liga',
  SA:  'soccer_italy_serie_a',
  BL1: 'soccer_germany_bundesliga',
  DED: 'soccer_netherlands_eredivisie',
  PPL: 'soccer_portugal_primeira_liga',
  BSA: 'soccer_brazil_campeonato',
  CL:  'soccer_uefa_champs_league',
  CLI: 'soccer_conmebol_copa_libertadores',
};

/**
 * Value d'un pari : espérance de gain par unité misée.
 *   value > 0  → le pari est rentable sur la durée
 *   value = 0  → neutre
 *   value < 0  → perdant sur la durée
 * @param {number} probabilite  0 à 1, estimée par Victor
 * @param {number} cote         cote décimale du marché
 * @returns {number|null}
 */
export function calculerValue(probabilite, cote) {
  const p = Number(probabilite), c = Number(cote);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return null;
  if (p <= 0 || p > 1 || c < 1.01) return null;
  return Number((p * c - 1).toFixed(4));
}

/** Probabilité implicite du marché, marge bookmaker incluse. */
export function probaImplicite(cote) {
  const c = Number(cote);
  if (!Number.isFinite(c) || c < 1.01) return null;
  return Number((1 / c).toFixed(4));
}

/** Moyenne des cotes proposées par les bookmakers pour une issue. */
function moyenne(valeurs) {
  const v = valeurs.filter(x => Number.isFinite(x) && x >= 1.01);
  if (v.length === 0) return null;
  return Number((v.reduce((a, b) => a + b, 0) / v.length).toFixed(2));
}

/** Agrège les bookmakers d'un évènement en cotes moyennes par marché. */
/** Bookmakers de référence, du plus juste au moins juste. */
export const SHARPS = [/^pinnacle/i, /^betfair(?!.*sportsbook)/i, /^matchbook/i, /^smarkets/i];

export function agregerEvenement(ev) {
  const h2h = { home: [], draw: [], away: [] };
  const totals = new Map(); // seuil -> { over: [], under: [] }

  // ── Meilleure cote, en plus de la moyenne ──
  // La moyenne porte la marge des bookmakers : le CLV du 02/10 a mesuré
  // −4,7 % de valeur à la cote moyenne publiée, soit à peu près cette
  // marge. La meilleure cote du marché la réduit, et elle est déjà dans la
  // réponse : l'afficher ne coûte aucun crédit. La value reste calculée sur
  // la MOYENNE — plus prudente — pour ne pas laisser passer davantage de
  // paris sur la foi d'un seul bookmaker.
  // Classée sur la cote NETTE : une bourse de paris prélève une commission
  // sur le gain (victor/commission.js). 3,00 chez Betfair vaut 2,90, moins
  // qu'un 2,95 chez un bookmaker classique.
  const meilleures = {};
  const noter = (cle, prix, bookmaker) => {
    const c = Number(prix);
    if (!Number.isFinite(c) || c < 1.01) return;
    if (!BOURSES_CANDIDATES && commissionDe(bookmaker)) return;
    const nette = coteNette(c, bookmaker);
    if (!meilleures[cle] || nette > meilleures[cle].nette) meilleures[cle] = { cote: c, nette, bookmaker: bookmaker || '?' };
  };

  // Le marché complet des bookmakers les plus précis (Pinnacle, bourses de
  // paris) : référence « sharp » du juste prix. L'enquête du 02/12
  // (scripts/ecart-valeurs.js) a montré que quand une bourse contredit la
  // moyenne des bookmakers, c'est elle qui a raison. Voir probaSharp.
  const sharps = {};
  for (const bk of ev.bookmakers || []) {
    const titre = String(bk.title || '');
    if (!SHARPS.some(r => r.test(titre))) continue;
    const marche = {};
    for (const m of bk.markets || []) {
      for (const o of m.outcomes || []) {
        const c = Number(o.price);
        if (!(c >= 1.01)) continue;
        if (m.key === 'h2h') {
          if (o.name === ev.home_team) marche['1X2:HOME'] = c;
          else if (o.name === ev.away_team) marche['1X2:AWAY'] = c;
          else if (o.name === 'Draw') marche['1X2:DRAW'] = c;
        } else if (m.key === 'totals' && o.point != null) {
          if (o.name === 'Over') marche[`OU:OVER:${o.point}`] = c;
          else if (o.name === 'Under') marche[`OU:UNDER:${o.point}`] = c;
        }
      }
    }
    if (Object.keys(marche).length) sharps[titre] = marche;
  }

  for (const bk of ev.bookmakers || []) {
    for (const m of bk.markets || []) {
      if (m.key === 'h2h') {
        for (const o of m.outcomes || []) {
          if (o.name === ev.home_team)      { h2h.home.push(o.price); noter('1X2:HOME', o.price, bk.title); }
          else if (o.name === ev.away_team) { h2h.away.push(o.price); noter('1X2:AWAY', o.price, bk.title); }
          else if (o.name === 'Draw')       { h2h.draw.push(o.price); noter('1X2:DRAW', o.price, bk.title); }
        }
      } else if (m.key === 'totals') {
        for (const o of m.outcomes || []) {
          const seuil = o.point;
          if (seuil == null) continue;
          if (!totals.has(seuil)) totals.set(seuil, { over: [], under: [] });
          if (o.name === 'Over')       { totals.get(seuil).over.push(o.price);  noter(`OU:OVER:${seuil}`, o.price, bk.title); }
          else if (o.name === 'Under') { totals.get(seuil).under.push(o.price); noter(`OU:UNDER:${seuil}`, o.price, bk.title); }
        }
      }
    }
  }

  const marches = {
    '1X2:HOME': moyenne(h2h.home),
    '1X2:DRAW': moyenne(h2h.draw),
    '1X2:AWAY': moyenne(h2h.away),
  };
  for (const [seuil, o] of totals) {
    const over = moyenne(o.over), under = moyenne(o.under);
    if (over)  marches[`OU:OVER:${seuil}`]  = over;
    if (under) marches[`OU:UNDER:${seuil}`] = under;
  }

  return { marches, meilleures, sharps, bookmakers: (ev.bookmakers || []).length };
}

/** Résumé lisible injecté dans le prompt. */
function resumer(marches) {
  const bouts = [];
  if (marches['1X2:HOME']) bouts.push(`1 ${marches['1X2:HOME']}`);
  if (marches['1X2:DRAW']) bouts.push(`N ${marches['1X2:DRAW']}`);
  if (marches['1X2:AWAY']) bouts.push(`2 ${marches['1X2:AWAY']}`);
  if (marches['OU:OVER:2.5'])  bouts.push(`+2.5 ${marches['OU:OVER:2.5']}`);
  if (marches['OU:UNDER:2.5']) bouts.push(`-2.5 ${marches['OU:UNDER:2.5']}`);
  return bouts.join(' · ');
}

/**
 * Liste des compétitions de football actives chez The Odds API.
 * Cet appel ne consomme aucun crédit.
 */
async function sportsActifs() {
  if (!ODDS_KEY) return [];
  try {
    const r = await fetchWithTimeout(`https://api.the-odds-api.com/v4/sports/?apiKey=${ODDS_KEY}`, {}, 20_000);
    noterQuota(r.headers);   // gratuit, mais donne le solde du mois
    if (!r.ok) return [];
    return (await r.json()).filter(s => s.key?.startsWith('soccer_') && s.active);
  } catch { return []; }
}

/**
 * Calendrier via The Odds API — 45 compétitions, **sans consommer de crédit**.
 *
 * Vérifié : /events laisse le compteur inchangé (498 → 498 sur 3 appels).
 * Couvre MLS, Liga MX, championnats scandinaves, asiatiques, 2e divisions
 * et coupes — soit 3,5× la couverture de football-data.
 *
 * ⚠️ Ces matchs n'ont ni classement ni forme : Victor les verra mais
 * refusera de parier dessus tant qu'aucune statistique n'est disponible.
 * Leur intérêt est la visibilité du programme et la présence de cotes.
 *
 * @returns {Promise<Fixture[]>}
 */
export async function getOddsEvents(dateISO) {
  if (!ODDS_KEY) return [];
  const sports = await sportsActifs();
  if (sports.length === 0) return [];

  const out = [];
  const LOT = 5; // concurrence modérée : gratuit en crédits, pas en débit HTTP

  for (let i = 0; i < sports.length; i += LOT) {
    const lot = sports.slice(i, i + LOT);
    const res = await Promise.all(lot.map(async (s) => {
      try {
        const r = await fetchWithTimeout(
          `https://api.the-odds-api.com/v4/sports/${s.key}/events?apiKey=${ODDS_KEY}&dateFormat=iso`, {}, 20_000);
        noterQuota(r.headers);
        if (!r.ok) return [];
        const evenements = await r.json();
        return (Array.isArray(evenements) ? evenements : [])
          .filter(e => (e.commence_time || '').slice(0, 10) === dateISO)
          .map(e => ({
            sport: 'Football',
            competition: s.title || s.key,
            codeCompet: '',
            fixtureId: e.id ?? null,
            homeId: null, awayId: null,   // pas d'identifiant commun avec football-data
            match: `${e.home_team} vs ${e.away_team}`,
            home: e.home_team || '',
            away: e.away_team || '',
            debutUTC: e.commence_time || null,
            heure: heureParis(e.commence_time),
            dateISO,
            status: 'NS',
            homeGoals: null, awayGoals: null,
            venue: '',
            source: 'odds-api',
            sportKey: s.key,
          }));
      } catch { return []; }
    }));
    out.push(...res.flat());
  }

  console.log(`   🗓️  The Odds API: ${out.length} match(s) sur ${sports.length} compétition(s) (0 crédit)`);
  return out;
}

/** Clé de sport The Odds API d'un match normalisé, ou null. Pur. */
export const sportDe = (f) => SPORT_KEYS[f.codeCompet] || f.sportKey || null;

/** Clés de sport à interroger, les plus fournies d'abord, sous le plafond. Pur. */
export function sportsAInterroger(fixtures = [], max = MAX_COMPETS) {
  const parSport = new Map();
  for (const f of fixtures) {
    const sp = sportDe(f);
    if (sp) parSport.set(sp, (parSport.get(sp) || 0) + 1);
  }
  return [...parSport.entries()].sort((a, b) => b[1] - a[1]).map(([sp]) => sp).slice(0, max);
}

/**
 * Récupère les cotes du marché pour les matchs du jour.
 * Silencieux et inoffensif si ODDS_API_KEY est absente.
 *
 * @param {Array} fixtures  matchs normalisés (victor/sources.js)
 * @returns {Promise<Map<number|string, {marches:object, resume:string, bookmakers:number}>>}
 */
export async function getOdds(fixtures = []) {
  const out = new Map();
  if (!ODDS_KEY) {
    console.log('   💰 Cotes: ODDS_API_KEY absente — value bet non calculable');
    return out;
  }

  // ── Quelles compétitions interroger ──
  // Seuls les matchs football-data (codeCompet) étaient cotés. Depuis que
  // football-data ne sert plus la saison européenne (21/09), les matchs du
  // jour viennent de The Odds API… qui n'en recevaient donc AUCUNE cote :
  // Victor les publiait avec une cote écrite par l'IA, la catégorie la moins
  // fiable de l'audit. Leur clé de sport est connue : on l'interroge aussi.
  // Les compétitions qui comptent le plus de matchs passent en premier, sous
  // le même plafond de crédits qu'avant.
  const sports = sportsAInterroger(fixtures);
  if (sports.length === 0) {
    console.log('   💰 Cotes: aucune compétition couverte par The Odds API aujourd\'hui');
    return out;
  }

  let restants = null, payees = 0, recyclees = 0, perimees = 0, horsBudget = 0;

  for (const sport of sports) {
    try {
      let evenements = cacheLire(sport);
      if (evenements) {
        recyclees++;
      } else if (!victorPeutAcheter(CREDITS_PAR_COMPET)) {
        // Budget du jour consommé : les cotes du matin plutôt que rien, et
        // rien plutôt qu'un mois à sec.
        evenements = cacheLirePerime(sport);
        if (!evenements) { horsBudget++; continue; }
        perimees++;
      } else {
        const url = `https://api.the-odds-api.com/v4/sports/${sport}/odds/`
          + `?apiKey=${ODDS_KEY}&regions=eu&markets=h2h,totals&oddsFormat=decimal`;
        const resp = await fetchWithTimeout(url, {}, 20_000);
        restants = resp.headers.get('x-requests-remaining') ?? restants;
        noterQuota(resp.headers);

        if (resp.status === 401) { console.warn('   ⚠️  Cotes: clé refusée (401)'); return out; }
        if (resp.status === 429) { console.warn('   ⚠️  Cotes: quota mensuel épuisé'); return out; }
        if (!resp.ok) { console.warn(`   ⚠️  Cotes ${sport}: HTTP ${resp.status}`); continue; }

        evenements = await resp.json();
        cacheEcrire(sport, evenements);
        noterAchatVictor();
        payees++;
      }

      // Rapprochement avec nos matchs : équipes normalisées + même jour.
      for (const ev of evenements) {
        const dom = normalizeTeam(ev.home_team), ext = normalizeTeam(ev.away_team);
        const jour = (ev.commence_time || '').slice(0, 10);

        // Un match venu de The Odds API porte l'identifiant de l'évènement :
        // rapprochement exact, sans passer par les noms.
        const f = fixtures.find(x => x.source === 'odds-api' && x.fixtureId === ev.id) || fixtures.find(x => {
          if (sportDe(x) !== sport) return false;
          const a = normalizeTeam(x.home), b = normalizeTeam(x.away);
          const memeJour = !x.dateISO || !jour || Math.abs(new Date(x.dateISO) - new Date(jour)) <= 864e5;
          return memeJour
            && (a.includes(dom) || dom.includes(a))
            && (b.includes(ext) || ext.includes(b));
        });
        if (!f || !f.fixtureId) continue;

        const { marches, meilleures, sharps, bookmakers } = agregerEvenement(ev);
        if (Object.keys(marches).length === 0) continue;
        out.set(f.fixtureId, { marches, meilleures, sharps, bookmakers, resume: resumer(marches) });
      }
    } catch (err) {
      console.warn(`   ⚠️  Cotes ${sport}: ${err.name === 'AbortError' ? 'timeout' : err.message}`);
    }
  }

  // Consommation tracée : sans ce chiffre, une dérive de crédits reste
  // invisible jusqu'au jour où l'API répond 429 et où Victor ne peut
  // plus rien calculer. On la CALCULE (2 crédits par compétition, cf. en
  // tête de fichier) plutôt que de la déduire de x-requests-remaining :
  // cet en-tête est renvoyé APRÈS la requête, un delta entre la première
  // et la dernière réponse oublierait toujours le coût de la première.
  const consommes = payees * CREDITS_PAR_COMPET;
  console.log(`   💰 Cotes: ${out.size} match(s) cotés sur ${sports.length} compétition(s)`
    + ` — ${payees} interrogée(s), ${recyclees} depuis le cache`
    + (perimees ? `, ${perimees} relue(s) du matin (budget du jour)` : '')
    + (horsBudget ? `, ${horsBudget} sautée(s) faute de budget` : '')
    + ` · ${consommes} crédit(s) consommé(s)`
    + (restants != null ? `, ${restants} restant(s) ce mois` : ''));
  return out;
}

/**
 * Traduit un pronostic en clé de marché, pour retrouver sa cote.
 * Volontairement conservateur : en cas de doute, on renvoie null plutôt
 * que d'associer une cote au mauvais pari.
 */
export function cleMarche(pronostic, homeName = '', awayName = '') {
  const p = String(pronostic || '').toLowerCase().replace(',', '.');
  const dom = normalizeTeam(homeName), ext = normalizeTeam(awayName);
  const pn  = normalizeTeam(p);
  const viseDom = dom && pn.includes(dom);
  const viseExt = ext && pn.includes(ext);

  const mTot = p.match(/(over|under|plus de|moins de)\s*(\d+(?:\.\d+)?)/);
  if (mTot) {
    const sens = /over|plus de/.test(mTot[1]) ? 'OVER' : 'UNDER';
    return `OU:${sens}:${parseFloat(mTot[2])}`;
  }

  // « Pas de match nul » est une double chance 12, l'exact contraire d'un
  // nul. Ce libellé est celui que libelleCode('DC:12') produit : sans ce
  // test, il était associé à 1X2:DRAW. Voir evaluerValue.
  if (/\b(pas de|sans|no)\s+(match\s+)?(nul|draw)\b/.test(p)) return null;

  if (/\bnul\b|\bdraw\b/.test(p) && !/double|ou\b/.test(p)) return '1X2:DRAW';

  if (/victoire|win|gagne/.test(p) && !/double/.test(p)) {
    if (viseDom && !viseExt) return '1X2:HOME';
    if (viseExt && !viseDom) return '1X2:AWAY';
    if (/dom|home|\b1\b/.test(p)) return '1X2:HOME';
    if (/ext|away|\b2\b/.test(p)) return '1X2:AWAY';
  }

  return null; // double chance, handicap, BTTS : non couverts par h2h/totals
}

/**
 * Enrichit un event de Victor avec la cote réelle et la value calculée.
 * @returns {{cote:number, value:number, probaMarche:number}|null}
 */
export function evaluerValue(ev, cotesDuMatch) {
  if (!cotesDuMatch?.marches) return null;
  // ── Le code fait foi, pas le libellé ──
  // La cote était cherchée en relisant le LIBELLÉ du pari. Or le libellé de
  // DC:12 est « Pas de match nul » : cleMarche y lisait « nul » et rendait la
  // cote du MATCH NUL. Du 06 au 20/09, sept doubles chances ont été publiées
  // à 3,01–3,80 au lieu d'environ 1,35, marquées « cote confirmée », et
  // comptées gagnantes à ces cotes dans le rendement de Victor. Mesuré le
  // 02/10 par le CLV (prono/clv.js) : cote publiée 3,80, prix juste 1,34.
  //
  // Le code de pari est validé en amont (validerEvent) : on cherche CETTE
  // ligne-là, et si le marché ne la cote pas, il n'y a pas de cote — le
  // pari est alors rejeté comme « non coté par le marché ». Le libellé ne
  // sert plus que pour les événements sans code (anciens formats).
  const cle  = ev?.pari_code
    ? ev.pari_code
    : cleMarche(ev?.pronostic_principal, ev?.equipe_a, ev?.equipe_b);
  const cote = cle ? cotesDuMatch.marches[cle] : null;
  if (!cote) return null;

  const value = calculerValue(ev?.probabilite, cote);
  if (value === null) return null;

  const meilleure = cotesDuMatch.meilleures?.[cle] || null;
  return { cote, value, probaMarche: probaImplicite(cote), meilleure };
}

export default { getOdds, calculerValue, probaImplicite, cleMarche, evaluerValue };
