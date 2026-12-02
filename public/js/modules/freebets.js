// ══════════════════════════════════════════════
// public/js/modules/freebets.js — transformer une offre de bookmaker en gain sûr
// ══════════════════════════════════════════════
//
// La source de gain régulier la plus sûre pour un particulier (02/12) : les
// offres des bookmakers (freebet, pari remboursé, pari qualificatif). On
// joue l'offre chez le bookmaker A et on COUVRE toutes les autres issues
// chez d'autres bookmakers (ou on « lay » sur une bourse), de sorte que le
// gain soit le même quel que soit le résultat. Aucune prédiction : du calcul.
//
// Formules (n issues couvertes aux cotes O_i, cote jouée B) :
//   • Freebet (mise non rendue) F : S_i = F(B−1)/O_i, gain G = F(B−1)(1 − Σ1/O_i)
//   • Freebet, lay sur une bourse (cote L, commission c) :
//       mise lay = F(B−1)/(L−c), gain G = mise lay × (1−c)
//   • Pari remboursé en freebet si perdu (mise R, freebet reconvertie au
//     taux k) : S_i = R(B−k)/O_i, G = R(B−1) − R(B−k)·Σ1/O_i
//   • Pari qualificatif (argent réel R) : S_i = R·B/O_i, G = R·B(1 − Σ1/O_i) − R
//
// Un seul compte par personne : ouvrir plusieurs comptes ou jouer avec
// l'identité d'un autre est une fraude. Pur : testable sous Node.

import { echapperHtml as e } from './securite.js';

const nombre = (x) => Number(String(x ?? '').replace(',', '.'));
const valides = (cotes) => cotes.map(nombre).filter(c => Number.isFinite(c) && c > 1);

/** Freebet à mise non rendue, couverte chez d'autres bookmakers. */
export function convertirFreebet({ montant, coteJouee, cotesCouverture = [] } = {}) {
  const F = nombre(montant), B = nombre(coteJouee), O = valides(cotesCouverture);
  if (!(F > 0) || !(B > 1) || !O.length) return null;
  const base = F * (B - 1);
  const couvertures = O.map(o => base / o);
  const gain = base * (1 - O.reduce((a, o) => a + 1 / o, 0));
  return { type: 'freebet', couvertures, gain, taux: gain / F, engage: couvertures.reduce((a, b) => a + b, 0) };
}

/** Freebet à mise non rendue, couverte par un « lay » sur une bourse de paris. */
export function convertirFreebetLay({ montant, coteJouee, coteLay, commission = 0.05 } = {}) {
  const F = nombre(montant), B = nombre(coteJouee), L = nombre(coteLay), c = nombre(commission);
  if (!(F > 0) || !(B > 1) || !(L > 1) || !(c >= 0 && c < 1) || L <= c) return null;
  const miseLay = F * (B - 1) / (L - c);
  const gain = miseLay * (1 - c);
  return { type: 'lay', miseLay, responsabilite: miseLay * (L - 1), gain, taux: gain / F };
}

/** Pari remboursé en freebet s'il est perdu ; la freebet est reconvertie au taux k. */
export function pariRembourse({ mise, coteJouee, cotesCouverture = [], tauxFreebet = 0.7 } = {}) {
  const R = nombre(mise), B = nombre(coteJouee), k = nombre(tauxFreebet), O = valides(cotesCouverture);
  if (!(R > 0) || !(B > 1) || !(k >= 0 && k <= 1) || !O.length) return null;
  const couvertures = O.map(o => R * (B - k) / o);
  const gain = R * (B - 1) - R * (B - k) * O.reduce((a, o) => a + 1 / o, 0);
  return { type: 'rembourse', couvertures, gain, taux: gain / R, engage: R + couvertures.reduce((a, b) => a + b, 0) };
}

/** Pari qualificatif en argent réel (pour débloquer une offre) : son coût. */
export function pariQualificatif({ mise, coteJouee, cotesCouverture = [] } = {}) {
  const R = nombre(mise), B = nombre(coteJouee), O = valides(cotesCouverture);
  if (!(R > 0) || !(B > 1) || !O.length) return null;
  const couvertures = O.map(o => R * B / o);
  const gain = R * B * (1 - O.reduce((a, o) => a + 1 / o, 0)) - R;
  return { type: 'qualificatif', couvertures, gain, taux: gain / R, engage: R + couvertures.reduce((a, b) => a + b, 0) };
}

const eur = (x) => `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(2).replace('.', ',')} €`;

/** Résultat lisible d'un calcul. */
export function htmlResultatFreebet(r, { cotesCouverture = [] } = {}) {
  if (!r) return '<div class="vm-note">Renseigne le montant, la cote jouée et au moins une cote de couverture (toutes supérieures à 1).</div>';
  const O = valides(cotesCouverture);
  const lignes = r.type === 'lay'
    ? `<div class="pick-ligne"><span>Mise « lay »</span> ${eur(r.miseLay)} (responsabilité ${eur(r.responsabilite)})</div>`
    : r.couvertures.map((s, i) => `<div class="pick-ligne"><span>Couverture ${i + 1}</span> miser ${eur(s)} à la cote ${O[i].toFixed(2).replace('.', ',')}</div>`).join('');
  const sens = r.gain >= 0 ? 'pos' : 'neg';
  return `${lignes}
  <div class="pick-ligne"><span>Résultat garanti</span> <b class="${sens}">${eur(r.gain)}</b> quel que soit le score (${(r.taux * 100).toFixed(0)} % ${r.type === 'qualificatif' ? 'de la mise' : r.type === 'rembourse' ? 'de la mise' : 'de la freebet'})</div>`;
}

/** La carte du calculateur. Les champs sont lus par window.calculerFreebet (app.js). */
export function htmlFreebets() {
  const champ = (id, libelle, valeur, aide = '') => `<label class="fb-champ"><span>${e(libelle)}</span>
    <input id="${id}" inputmode="decimal" value="${e(valeur)}" oninput="calculerFreebet()">${aide ? `<small>${e(aide)}</small>` : ''}</label>`;
  return `<div class="card" id="carteFreebets">
  <div class="titre-section">Calculateur d'offres (freebets)</div>
  <div class="vm-note" style="margin:0 0 10px">Une offre de bookmaker (freebet, pari remboursé) transformée en gain sûr : tu joues l'offre chez un bookmaker et tu couvres les autres issues ailleurs. Le résultat est le même quel que soit le score. Aucune prédiction, seulement du calcul.</div>
  <div class="tabs" id="fbTypes">
    <button class="tab active" data-fb="freebet" onclick="choisirFreebet('freebet')">Freebet</button>
    <button class="tab" data-fb="lay" onclick="choisirFreebet('lay')">Freebet + bourse</button>
    <button class="tab" data-fb="rembourse" onclick="choisirFreebet('rembourse')">Pari remboursé</button>
    <button class="tab" data-fb="qualificatif" onclick="choisirFreebet('qualificatif')">Pari qualificatif</button>
  </div>
  <div class="fb-grille">
    ${champ('fbMontant', 'Montant (freebet ou mise)', '10')}
    ${champ('fbCote', 'Cote jouée avec l\'offre', '4', 'Plus elle est haute, meilleure est la conversion d\'une freebet.')}
    ${champ('fbCouv', 'Cotes de couverture (autres issues)', '1,95 ; 3,6', 'Une cote par issue restante, chez d\'autres bookmakers, séparées par « ; ».')}
    ${champ('fbLay', 'Cote « lay » sur la bourse', '4,1')}
    ${champ('fbCommission', 'Commission de la bourse (%)', '5')}
    ${champ('fbTaux', 'Conversion espérée de la freebet (%)', '70', 'Pour le pari remboursé : ce que vaudra la freebet reçue si le pari est perdu.')}
  </div>
  <div id="fbResultat" class="pick-lignes" style="margin-top:12px"></div>
  <div class="vm-note" style="margin-top:10px">Vérifie les conditions de l'offre (cote minimale, délai). Un seul compte par personne : en ouvrir plusieurs est une fraude. Les cotes bougent : couvre juste après avoir joué l'offre.</div>
</div>`;
}

/** Lit les champs (valeurs brutes) et calcule selon le type. Pur. */
export function calculerDepuisChamps(type, v = {}) {
  const couv = String(v.couverture || '').split(/[;\s]+/).filter(Boolean);
  if (type === 'lay') return { r: convertirFreebetLay({ montant: v.montant, coteJouee: v.cote, coteLay: v.lay, commission: nombre(v.commission) / 100 }), couv: [] };
  if (type === 'rembourse') return { r: pariRembourse({ mise: v.montant, coteJouee: v.cote, cotesCouverture: couv, tauxFreebet: nombre(v.taux) / 100 }), couv };
  if (type === 'qualificatif') return { r: pariQualificatif({ mise: v.montant, coteJouee: v.cote, cotesCouverture: couv }), couv };
  return { r: convertirFreebet({ montant: v.montant, coteJouee: v.cote, cotesCouverture: couv }), couv };
}

export default { convertirFreebet, convertirFreebetLay, pariRembourse, pariQualificatif, htmlFreebets, htmlResultatFreebet, calculerDepuisChamps };
