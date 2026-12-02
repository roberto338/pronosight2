// ══════════════════════════════════════════════
// victor/systemes.js — rejouer l'historique des paris sous différents systèmes
// ══════════════════════════════════════════════
//
// Question posée le 02/12 : « par rapport à tous les paris perdus ou gagnés
// depuis le lancement, quel système mettre en place pour maximiser les
// gains ? »
//
// Trois familles de systèmes, toutes rejouées dans l'ordre chronologique :
//   1. Filtres  : ne jouer qu'une partie des paris (type, cote, avantage…).
//   2. Mises    : mise fixe, gain constant, Kelly fractionné, martingale.
//   3. Apprentissage : ne jouer un segment que s'il a été gagnant AVANT,
//      sur les seuls paris déjà connus à cette date (aucun regard vers le futur).
//
// Le piège : sur ~200 paris, en testant 30 filtres, un ou deux paraissent
// toujours excellents par hasard. D'où le découpage chronologique : un
// système est CHOISI sur la première partie de l'historique, puis JUGÉ sur
// la suite, qu'il n'a jamais vue. Seul ce second chiffre compte.
//
// Pur : aucune base, aucun réseau.

/** Gain d'un pari pour une mise donnée. */
export const gainPari = (p, mise = 1) => (p.gagne ? mise * (Number(p.cote) - 1) : -mise);

/**
 * Bilan d'une suite de paris à mise fixe d'1 unité.
 * @returns {{n, gagnes, profit, roi, ic95: [number, number], attendu, plusBas}}
 *   roi : profit / mises ; ic95 : intervalle approché du rendement ;
 *   attendu : taux de réussite que prévoyaient les cotes (Σ 1/cote / n) ;
 *   plusBas : pire creux de la courbe de gains (en unités).
 */
export function bilanFixe(paris = []) {
  const n = paris.length;
  if (!n) return { n: 0, gagnes: 0, profit: 0, roi: null, ic95: [null, null], attendu: null, plusBas: 0 };
  let profit = 0, sommet = 0, plusBas = 0, gagnes = 0, inv = 0;
  const r = [];
  for (const p of paris) {
    const g = gainPari(p);
    r.push(g);
    profit += g;
    if (p.gagne) gagnes++;
    inv += 1 / Number(p.cote);
    sommet = Math.max(sommet, profit);
    plusBas = Math.min(plusBas, profit - sommet);
  }
  const roi = profit / n;
  const variance = r.reduce((a, x) => a + (x - roi) ** 2, 0) / Math.max(1, n - 1);
  const marge = 1.96 * Math.sqrt(variance / n);
  return { n, gagnes, profit, roi, ic95: [roi - marge, roi + marge], attendu: inv / n, plusBas };
}

/**
 * Rejoue une suite de paris avec une règle de mise, sur une bankroll.
 * @param {(ctx: {p, bankroll, historique}) => number} regle  mise en unités
 * @returns {{mises, profit, roi, bankrollFinale, plusBasBankroll, plusGrosseMise, ruine}}
 */
export function rejouer(paris = [], regle, { bankroll = 100 } = {}) {
  let br = bankroll, mises = 0, plusBas = bankroll, plusGrosse = 0, ruine = false;
  const historique = [];
  for (const p of paris) {
    if (br <= 0) { ruine = true; break; }
    let mise = Math.max(0, Number(regle({ p, bankroll: br, historique })) || 0);
    if (mise > br) mise = br;
    const g = gainPari(p, mise);
    br += g;
    mises += mise;
    plusGrosse = Math.max(plusGrosse, mise);
    plusBas = Math.min(plusBas, br);
    historique.push({ ...p, mise, gain: g });
  }
  const profit = br - bankroll;
  return { mises, profit, roi: mises ? profit / mises : null, bankrollFinale: br, plusBasBankroll: plusBas, plusGrosseMise: plusGrosse, ruine };
}

/** Règles de mise. Chacune renvoie la mise du prochain pari. */
export const MISES = {
  fixe: () => 1,
  // Miser pour gagner toujours 1 unité : moins sur les grosses cotes.
  gainConstant: ({ p }) => 1 / (Number(p.cote) - 1),
  // Kelly au quart, sur la probabilité JUSTE du marché (jamais celle de l'IA),
  // plafonné à 3 % de la bankroll. Sans probabilité juste : pas de pari.
  kellyQuart: ({ p, bankroll }) => {
    const q = Number(p.proba_juste), c = Number(p.cote);
    if (!(q > 0) || !(c > 1)) return 0;
    const f = (q * c - 1) / (c - 1);
    return f > 0 ? Math.min(bankroll * f / 4, bankroll * 0.03) : 0;
  },
  // Martingale : doubler après une perte, revenir à 1 après un gain (plafond 64).
  martingale: ({ historique }) => {
    let m = 1;
    for (let i = historique.length - 1; i >= 0 && !historique[i].gagne; i--) m *= 2;
    return Math.min(m, 64);
  },
};

/**
 * Apprentissage sans regard vers le futur : un pari n'est joué que si son
 * segment (cle(p)) était gagnant sur les paris ANTÉRIEURS, avec au moins
 * `min` paris déjà notés. Les paris d'un même jour ne s'éclairent pas entre eux.
 */
export function apprentissage(paris = [], cle, { min = 15 } = {}) {
  const passe = new Map();       // segment → { n, profit }
  const joues = [];
  let jour = null, enAttente = [];
  const solder = () => {
    for (const p of enAttente) {
      const k = cle(p);
      const s = passe.get(k) || { n: 0, profit: 0 };
      s.n++; s.profit += gainPari(p);
      passe.set(k, s);
    }
    enAttente = [];
  };
  for (const p of paris) {
    if (p.date !== jour) { solder(); jour = p.date; }
    const s = passe.get(cle(p));
    if (s && s.n >= min && s.profit > 0) joues.push(p);
    enAttente.push(p);
  }
  return joues;
}

/**
 * Découpe chronologique : les `part` premiers paris servent à CHOISIR, le
 * reste à JUGER. Coupe entre deux jours, jamais au milieu d'une journée.
 */
export function decouper(paris = [], part = 0.6) {
  if (!paris.length) return { choix: [], test: [] };
  let i = Math.floor(paris.length * part);
  while (i < paris.length && i > 0 && paris[i].date === paris[i - 1].date) i++;
  return { choix: paris.slice(0, i), test: paris.slice(i) };
}

/**
 * Choisit, sur la partie « choix », le meilleur filtre (au moins `min`
 * paris retenus), et rapporte ce qu'il donne sur la partie « test ».
 * @param {{nom:string, garde:(p)=>boolean}[]} filtres
 */
export function choisirPuisJuger(paris, filtres, { part = 0.6, min = 20 } = {}) {
  const { choix, test } = decouper(paris, part);
  const notes = filtres.map(f => ({
    nom: f.nom,
    avant: bilanFixe(choix.filter(f.garde)),
    apres: bilanFixe(test.filter(f.garde)),
  }));
  const eligibles = notes.filter(x => x.avant.n >= min);
  const meilleur = eligibles.sort((a, b) => b.avant.roi - a.avant.roi)[0] || null;
  return { notes, meilleur, coupe: test[0]?.date ?? null, nChoix: choix.length, nTest: test.length };
}

export default { gainPari, bilanFixe, rejouer, MISES, apprentissage, decouper, choisirPuisJuger };
