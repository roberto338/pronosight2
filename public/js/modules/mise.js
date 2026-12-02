// ══════════════════════════════════════════════
// public/js/modules/mise.js — combien miser, et quel pari mettre en avant
// ══════════════════════════════════════════════
//
// Une seule source, partagée par le bot Telegram et le site. Pur.
//
// Rejoué le 02/12 sur tous les paris notés depuis le lancement
// (scripts/systemes-paris.js), chaque système choisi sur les 60 % les plus
// anciens puis jugé sur les 40 % suivants :
//
//  • Mise à GAIN CONSTANT (miser pour gagner la même somme, donc moins sur
//    les grosses cotes) : Victor +2,9 % au lieu de +0,8 % en mise fixe,
//    values de marché +0,3 % au lieu de −9,2 %. Elle n'invente aucun
//    avantage : elle limite ce que coûtent les outsiders perdus.
//  • Martingale (doubler après une perte) : −81 % de bankroll sur les values,
//    mises jusqu'à 64 unités. À déconseiller explicitement.
//  • Seul filtre gagnant sur la période jamais vue : victoire à DOMICILE à
//    cote sous 2,00 — 92 % gagnés pour 67 % prévus par les cotes (24 paris,
//    rendement +39 %, intervalle +20 % à +59 %). D'où le « pari phare ».
//    Encore peu de paris : présenté comme à confirmer, suivi à part.

export const GAIN_VISE = 0.01;      // chaque pari vise un gain de 1 % de la bankroll
export const MISE_PLAFOND = 0.05;   // jamais plus de 5 % sur un pari

/** Part de la bankroll à miser pour gagner GAIN_VISE à cette cote, ou null. */
export function partMise(cote) {
  const c = Number(cote);
  if (!(c > 1.01) || !Number.isFinite(c)) return null;
  return Math.min(MISE_PLAFOND, GAIN_VISE / (c - 1));
}

/** « 2 % », « 3,3 % », « 0,5 % » — ou '' sans cote utilisable. */
export function texteMise(cote) {
  const m = partMise(cote);
  if (m == null) return '';
  const p = m * 100;
  const arrondi = p >= 10 ? Math.round(p) : Math.round(p * 10) / 10;
  return `${String(arrondi).replace('.', ',')} %`;
}

/** Phrase complète pour un pari. */
export const phraseMise = (cote) => {
  const t = texteMise(cote);
  return t ? `Mise conseillée : ${t} de ta bankroll (pour viser +1 %)` : '';
};

/** Le pari phare : victoire à domicile, cote réellement touchée sous 2,00. */
export function estPariPhare(pariCode, cote) {
  const c = Number(cote);
  return String(pariCode || '').startsWith('1X2:HOME') && c > 1 && c < 2;
}

export const LIBELLE_PHARE = 'Pari phare';
export const EXPLICATION_PHARE = 'Victoire à domicile à cote sous 2,00 : le seul type de pari resté gagnant '
  + 'sur des paris jamais vus lors du choix (92 % gagnés pour 67 % prévus par les cotes, 24 paris). Encore à confirmer.';

export const MISE_EN_GARDE = 'Ne double jamais ta mise après une perte (martingale) : rejouée sur nos values, '
  + 'elle a fait perdre 81 % de la bankroll.';

export default { GAIN_VISE, MISE_PLAFOND, partMise, texteMise, phraseMise, estPariPhare, LIBELLE_PHARE, EXPLICATION_PHARE, MISE_EN_GARDE };
