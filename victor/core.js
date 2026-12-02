// ══════════════════════════════════════════════
// victor/core.js — Cerveau de Victor
// ══════════════════════════════════════════════

// ⚠️ Doit rester le TOUT PREMIER import : les imports ESM sont hoistés,
// donc db/database.js s'évaluerait avant un dotenv.config() placé dans le
// corps du module — et lirait un process.env.DATABASE_URL encore vide.
import 'dotenv/config';
import { query } from '../db/database.js';
import { VICTOR_PROMPT } from './prompt.js';
import { detectPatterns, formatPatternsForVictor } from './patterns.js';
import {
  getFixturesOfDay, getResultsOfDay, buildFormIndex, getStandings, getH2H,
  getScorers, formatFixturesForPrompt, fetchWithTimeout,
  demarrerBudgetSources, arreterBudgetSources,
  getContexteApiFootball, couvertureContexte, aDesDonnees, derniereErreurApiFootball,
} from './sources.js';
import { getContexteEspn } from './espn.js';
import { scoreEspnProno, lecteurScoresEspn } from './valeur-suivi.js';
import { detecterValeursMarche, prixJuste } from './valeur.js';
import { coteNette } from './commission.js';
import { getOdds, getOddsEvents, evaluerValue, cleMarche, sportDe } from './odds.js';
import { codeValide, evaluerCode, libelleCode, codeDepuisTexte } from './paris.js';

const GEMINI_API_KEY    = process.env.GEMINI_API_KEY;
const GEMINI_MODEL        = process.env.GEMINI_MODEL        || 'gemini-flash-latest';
const GEMINI_SEARCH_MODEL = process.env.GEMINI_SEARCH_MODEL || 'gemini-flash-latest';
const GEMMA_MODEL       = process.env.GEMMA_MODEL        || 'gemma-4-31b-it';
const GROQ_API_KEY      = process.env.GROQ_API_KEY;
// llama-3.3-70b-versatile a été RETIRÉ par Groq (constaté le 18/08/2026,
// remonté par /api/victor/health). Le moteur de secours était donc mort
// sans que rien ne le signale : en cas de panne Google, Victor n'avait
// plus aucun filet. Vérifié le 18/08 : gpt-oss-120b répond en mode JSON
// strict (finish_reason=stop, JSON parsable), 131 k de contexte.
const GROQ_MODEL        = process.env.GROQ_MODEL         || 'openai/gpt-oss-120b';

// Timeout de tout appel IA. Sans lui un blocage réseau fige le worker.
const AI_TIMEOUT_MS     = Number(process.env.AI_TIMEOUT_MS || 90_000);

// Plafond de réflexion des modèles 2.5. Les tokens de réflexion sont
// décomptés de maxOutputTokens : sans plafond, ils dévorent le budget et
// le JSON sort tronqué. Mesuré le 16/08 sur 102 matchs : 1625 tokens de
// réflexion + 6551 de réponse = plafond 8192 atteint, finishReason
// MAX_TOKENS, réponse coupée en plein milieu du premier pronostic. Avec
// un plafond à 1024 : finishReason STOP, JSON complet.
const THINKING_BUDGET   = Number(process.env.GEMINI_THINKING_BUDGET || 1024);

// Marge avant le coup d'envoi. Un pronostic publié 3 minutes avant le
// début n'est pas jouable en pratique : le temps que l'abonné lise le
// message et pose son pari, le match a commencé. 15 minutes est le
// minimum pour que l'information ait une valeur.
const MARGE_AVANT_COUP_ENVOI_MS = Number(process.env.MARGE_COUP_ENVOI_MIN || 15) * 60 * 1000;

// ══════════════════════════════════════════════
// BRIEFING — Contexte injecté dans chaque analyse
// ══════════════════════════════════════════════

/**
 * Construit le briefing contextuel pour Victor :
 * erreurs récentes, forces par sport, patterns actifs, règles.
 * @returns {string} Texte formaté à injecter dans le prompt
 */
export async function getVictorBriefing() {
  const lines = [];

  // ── Erreurs des 14 derniers jours ────────────
  try {
    const { rows: erreurs } = await query(`
      SELECT sport, competition, match, pronostic_principal,
             score_reel, date
      FROM ps_pronostics
      WHERE pronostic_correct = false
        AND date >= NOW() - INTERVAL '14 days'
      ORDER BY date DESC
      LIMIT 10
    `);

    if (erreurs.length > 0) {
      lines.push('=== ERREURS RÉCENTES (14 derniers jours) ===');
      erreurs.forEach(e => {
        lines.push(`• [${e.date?.toISOString().slice(0,10)}] ${e.match} — Paris raté: "${e.pronostic_principal}" | Résultat: ${e.score_reel || 'N/A'}`);
      });
      lines.push('→ Éviter de reproduire ces erreurs.\n');
    }
  } catch (err) {
    console.warn('⚠️ [Briefing] Erreurs récentes non disponibles:', err.message);
  }

  // ── Taux de réussite par sport (30 jours) ────
  try {
    const { rows: stats } = await query(`
      SELECT sport,
             COUNT(*) AS total,
             SUM(CASE WHEN pronostic_correct = true THEN 1 ELSE 0 END) AS corrects,
             ROUND(
               100.0 * SUM(CASE WHEN pronostic_correct = true THEN 1 ELSE 0 END)
               / NULLIF(COUNT(*), 0), 1
             ) AS taux
      FROM ps_pronostics
      WHERE pronostic_correct IS NOT NULL
        AND date >= NOW() - INTERVAL '30 days'
      GROUP BY sport
      ORDER BY taux DESC
    `);

    if (stats.length > 0) {
      lines.push('=== PERFORMANCE PAR SPORT (30 jours) ===');
      stats.forEach(s => {
        const emoji = s.taux >= 65 ? '🟢' : s.taux >= 50 ? '🟡' : '🔴';
        lines.push(`${emoji} ${s.sport}: ${s.taux}% (${s.corrects}/${s.total})`);
      });
      lines.push('');
    }
  } catch (err) {
    console.warn('⚠️ [Briefing] Stats sport non disponibles:', err.message);
  }

  // ── Patterns : volontairement ABSENTS d'ici ──────────────────
  // Ils étaient injectés ici SANS filtre ni limite : les 81 patterns
  // actifs, soit 10 430 caractères, dont des taux à 50,6 % — un pile ou
  // face présenté comme un signal. Et runVictor injecte déjà sa propre
  // sélection, filtrée sur les compétitions du jour et limitée à 20.
  // Les patterns arrivaient donc en double, la version d'ici noyant les
  // vrais signaux (87 %) sous des dizaines de lignes sans valeur.
  // Une seule source désormais : celle de runVictor.

  // ── Dernières règles Victor ──────────────────
  try {
    const { rows: rules } = await query(`
      SELECT semaine, regles, biais, sports_prudence
      FROM ps_victor_rules
      ORDER BY created_at DESC
      LIMIT 1
    `);

    if (rules.length > 0) {
      const r = rules[0];
      lines.push(`=== RÈGLES VICTOR (semaine ${r.semaine}) ===`);
      if (Array.isArray(r.regles) && r.regles.length > 0) {
        r.regles.forEach(regle => lines.push(`• ${regle}`));
      }
      if (r.sports_prudence && Object.keys(r.sports_prudence).length > 0) {
        lines.push(`⚠️ Sports à aborder avec prudence: ${JSON.stringify(r.sports_prudence)}`);
      }
      lines.push('');
    }
  } catch (err) {
    console.warn('⚠️ [Briefing] Règles non disponibles:', err.message);
  }

  return lines.length > 0
    ? lines.join('\n')
    : '(Première analyse — aucun historique disponible)';
}

// ══════════════════════════════════════════════
// APPEL CLAUDE API
// ══════════════════════════════════════════════

// ── Appel Gemini helper ───────────────────────
async function geminiRequest(contents, { maxTokens = 8000, jsonMode = false, search = false, model = null, noThinking = false, thinkingBudget = null } = {}) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY manquante');
  const body = {
    contents,
    generationConfig: {
      maxOutputTokens: Math.min(maxTokens, 8192),
      temperature: 0.4,
      ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
      // Les modèles 2.5 « pensent » avant de répondre, et ces tokens de
      // réflexion sont décomptés de maxOutputTokens. Mesuré sur l'arbitrage :
      // 383 tokens de réflexion sur un budget de 400 → 1 token de réponse,
      // finishReason=MAX_TOKENS, JSON tronqué. Sur une tâche de simple
      // jugement, la réflexion n'apporte rien et nuit à la fiabilité.
      ...(noThinking             ? { thinkingConfig: { thinkingBudget: 0 } }
        : thinkingBudget !== null ? { thinkingConfig: { thinkingBudget } }
        : {}),
    },
  };
  if (search) body.tools = [{ googleSearch: {} }];
  // Pour les recherches web, utiliser gemini-flash-latest (supporte search + retourne du texte)
  // Pour les analyses JSON, utiliser GEMINI_MODEL (gemini-2.5-flash)
  const modelName = model || (search ? GEMINI_SEARCH_MODEL : GEMINI_MODEL);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_API_KEY}`;
  // Timeout obligatoire : sans lui, un blocage réseau fige le worker
  // (concurrency 1) et le job reste 'running' indéfiniment.
  const resp = await fetchWithTimeout(
    url,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    AI_TIMEOUT_MS
  );
  if (!resp.ok) { const t = await resp.text(); throw new Error(`Gemini HTTP ${resp.status}: ${t.slice(0, 200)}`); }
  const data = await resp.json();
  if (data.error) throw new Error(`Gemini: ${data.error.message}`);

  // Une réponse coupée doit se voir dans les logs. Sans ça, l'échec se
  // manifeste 40 lignes plus loin sous la forme d'une erreur de parsing
  // JSON, qui pointe vers extractJSON alors que le fautif est le budget.
  const motifFin = data.candidates?.[0]?.finishReason;
  if (motifFin && motifFin !== 'STOP') {
    const u = data.usageMetadata || {};
    console.warn(`   ⚠️  Gemini finishReason=${motifFin} — réflexion ${u.thoughtsTokenCount ?? 0} + réponse ${u.candidatesTokenCount ?? 0} tokens (plafond ${Math.min(maxTokens, 8192)})`);
  }
  return data;
}

// ── Appel Groq (3e moteur — indépendant du quota Google) ──────
//
// ⚠️ Le mode JSON de Groq EXIGE le mot « json » quelque part dans les
// messages, sinon HTTP 400. D'où le suffixe ajouté au system prompt.
// (Vérifié : la casse n'a pas d'importance, « JSON » est accepté.)
/**
 * Réponse maximale qui ferait passer une requête refusée en 413, d'après
 * le message de Groq (« Limit 8000, Requested 9500 »). Null si le message
 * est illisible ou si la réponse deviendrait trop courte pour un JSON
 * complet. Pur.
 */
export function maxTokensApres413(message = '', maxTokens = 8000) {
  const m = String(message).match(/Limit\s+(\d+)\D+Requested\s+(\d+)/i);
  if (!m) return null;
  const exces = Number(m[2]) - Number(m[1]);
  const reduit = Math.floor(maxTokens - exces - 200);
  return exces > 0 && reduit >= 2000 ? reduit : null;
}

async function groqRequest(systemPrompt, userMessage, maxTokens = 8000, tentative = 1) {
  if (!GROQ_API_KEY) throw new Error('GROQ_API_KEY manquante');
  const resp = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userMessage },
      ],
      max_tokens: Math.min(maxTokens, 8000),
      temperature: 0.4,
      response_format: { type: 'json_object' },
    }),
  }, AI_TIMEOUT_MS);

  // Limite de débit : Groq indique combien de temps attendre. Une seule
  // relance — au-delà, mieux vaut échouer vite et laisser la file retenter.
  if (resp.status === 429 && tentative === 1) {
    const attente = Math.min(Number(resp.headers.get('retry-after') || 20), 60);
    console.warn(`   ⏳ Groq limite de débit — nouvelle tentative dans ${attente}s`);
    await new Promise(r => setTimeout(r, attente * 1000));
    return groqRequest(systemPrompt, userMessage, maxTokens, 2);
  }

  // Requête trop grande (413) : Groq compte la réponse maximale demandée
  // dans sa limite par minute. Le 14/10, Gemini (503) et Gemma (500) étaient
  // tombés ensemble et ce refus a fait échouer le job. Une seule relance,
  // avec une réponse maximale réduite de l'excédent annoncé par Groq.
  if (resp.status === 413 && tentative === 1) {
    const t = await resp.text();
    const reduit = maxTokensApres413(t, Math.min(maxTokens, 8000));
    if (reduit) {
      console.warn(`   ↻ Groq : requête trop grande — relance avec ${reduit} tokens de réponse`);
      return groqRequest(systemPrompt, userMessage, reduit, 2);
    }
    throw new Error(`Groq HTTP 413: ${t.slice(0, 400)}`);
  }

  if (!resp.ok) { const t = await resp.text(); throw new Error(`Groq HTTP ${resp.status}: ${t.slice(0, 200)}`); }
  const data = await resp.json();
  if (data.error) throw new Error(`Groq: ${data.error.message}`);
  // Ré-emballé au format Gemini pour qu'extractJSON n'ait qu'un seul format à gérer
  return { candidates: [{ content: { parts: [{ text: data.choices?.[0]?.message?.content || '' }] } }] };
}

/** Modèle exact derrière un moteur de la cascade, pour ps_pronostics.modele. */
function modeleDuMoteur(moteur) {
  const m = { gemini: GEMINI_MODEL, gemma: GEMMA_MODEL, groq: GROQ_MODEL }[moteur];
  return m ? String(m).slice(0, 64) : null;
}

// ── callAI : cascade Gemini JSON → Gemma → Groq ───────────────
//
// La découverte des matchs ne passe PLUS par googleSearch (quota
// épuisé + matchs hallucinés). Les faits arrivent déjà dans
// `userMessage`, construits par victor/sources.js. L'IA ne fait
// plus qu'analyser des données réelles.
async function callAI(systemPrompt, userMessage, maxTokens = 8000, { noThinking = false, messagesGroq = [] } = {}) {
  const erreurs = [];

  // ── 1. Gemini en mode JSON strict (primaire) ──
  if (GEMINI_API_KEY) {
    try {
      const contenu = [{ role: 'user', parts: [{ text: `${systemPrompt}\n\n---\n\n${userMessage}` }] }];
      let data = await geminiRequest(contenu,
        { maxTokens, jsonMode: true, noThinking, thinkingBudget: noThinking ? null : THINKING_BUDGET });

      // Filet : si la réponse est TOUJOURS coupée malgré le plafond (prompt
      // très long, journée à 100 matchs), on relance en supprimant toute
      // réflexion. Le budget de sortie passe alors entièrement dans le JSON.
      // Mieux vaut une analyse moins réfléchie qu'aucun pronostic du jour.
      if (!noThinking && data.candidates?.[0]?.finishReason === 'MAX_TOKENS') {
        console.warn('   ↻ Réponse tronquée — relance sans réflexion');
        data = await geminiRequest(contenu, { maxTokens, jsonMode: true, noThinking: true });
      }
      console.log(`   🤖 Moteur : Gemini (${GEMINI_MODEL})`);
      return { source: 'gemini', data };
    } catch (err) {
      erreurs.push(`gemini: ${err.message}`);
      console.warn(`   ⚠️  Gemini échoué (${err.message.slice(0, 120)}) — bascule Gemma`);
    }

    // ── 2. Gemma (même clé, quota distinct) ──
    // Gemma ne supporte pas responseMimeType → extractJSON parse le texte brut.
    try {
      const data = await geminiRequest(
        [{ role: 'user', parts: [{ text: `${systemPrompt}\n\n---\n\n${userMessage}\n\nRéponds UNIQUEMENT avec le JSON brut, sans markdown, sans texte avant ou après.` }] }],
        { maxTokens, jsonMode: false, model: GEMMA_MODEL }
      );
      console.log(`   🤖 Moteur : Gemma (${GEMMA_MODEL})`);
      return { source: 'gemma', data };
    } catch (err) {
      erreurs.push(`gemma: ${err.message}`);
      console.warn(`   ⚠️  Gemma échoué (${err.message.slice(0, 120)}) — bascule Groq`);
    }
  }

  // ── 3. Groq (fournisseur différent : survit à une panne Google) ──
  // Le 14/10 et le 03/11, Gemini (503) et Gemma (500) sont tombés ensemble et
  // Groq a refusé une requête trop grande (413) : sa limite par minute est
  // plus basse que la taille d'une journée à 40 matchs. Il reçoit alors des
  // versions allégées du message (moins de matchs, sans le contexte), dans
  // l'ordre — mieux vaut une analyse sur 12 matchs qu'aucune.
  if (GROQ_API_KEY) {
    const versions = [userMessage, ...messagesGroq];
    for (let i = 0; i < versions.length; i++) {
      try {
        const data = await groqRequest(
          `${systemPrompt}\n\nRéponds UNIQUEMENT avec du JSON valide.`,
          versions[i],
          maxTokens
        );
        console.log(`   🤖 Moteur : Groq (${GROQ_MODEL})${i ? ` — version allégée n° ${i}` : ''}`);
        return { source: 'groq', data };
      } catch (err) {
        const tropGrand = /Groq HTTP 413/.test(err.message);
        if (tropGrand && i < versions.length - 1) {
          console.warn(`   ↻ Groq : requête trop grande — nouvel essai avec un message allégé`);
          continue;
        }
        erreurs.push(`groq: ${err.message}`);
        break;
      }
    }
  }

  throw new Error(`Tous les moteurs IA ont échoué — ${erreurs.join(' | ')}`);
}

// ══════════════════════════════════════════════
// EXTRACTION JSON ROBUSTE
// ══════════════════════════════════════════════

export function extractJSON(aiResponse) {
  // Normalise les deux formats : { source, data } de callAI ou réponse brute
  const resp = aiResponse?.source ? aiResponse.data : aiResponse;

  let raw = '';

  // Format Gemini : candidates[0].content.parts[].text
  if (resp?.candidates) {
    raw = resp.candidates
      .flatMap(c => c.content?.parts || [])
      .filter(p => p.text)
      .map(p => p.text)
      .join('');
  }
  // Format Claude : content[].type=text
  else if (Array.isArray(resp?.content)) {
    raw = resp.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('');
  }
  // Fallback string brut
  else if (typeof resp === 'string') {
    raw = resp;
  }

  if (!raw) throw new Error('Réponse IA vide ou format inconnu');

  // Nettoie les blocs markdown
  let clean = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  // Cherche le premier { et le dernier }
  const start = clean.indexOf('{');
  if (start === -1) throw new Error('Aucun JSON trouvé dans la réponse IA');

  // Une réponse coupée AVANT sa première accolade fermante n'a aucun bloc
  // complet à isoler — elle n'est pas perdue pour autant : la tentative 4
  // sait refermer les structures ouvertes. Ce garde levait avant elle et
  // rendait la réparation inatteignable dans le pire cas, celui où elle
  // sert justement à quelque chose. Le 16/08, les trois essais du job
  // prematch sont morts ici, sur « Aucun JSON trouvé ».
  const end = clean.lastIndexOf('}');
  clean = end > start ? clean.slice(start, end + 1) : clean.slice(start);

  // Tentative 1 : parse direct
  try {
    return JSON.parse(clean);
  } catch (_) {}

  // Tentative 2 : remplace les retours ligne littéraux DANS les chaînes JSON
  // (Gemini peut mettre des \n réels dans analyse_tactique, contexte, etc.)
  try {
    const sanitized = clean.replace(
      /"((?:[^"\\]|\\.)*)"/g,
      (m) => m
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    );
    return JSON.parse(sanitized);
  } catch (_) {}

  // Tentative 3 : compacte tout sur une ligne + nettoyage global
  try {
    const oneLine = clean
      .replace(/[\x00-\x09\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
      .replace(/\n/g, ' ')
      .replace(/\r/g, ' ')
      .replace(/\s+/g, ' ');
    return JSON.parse(oneLine);
  } catch (_) {}

  // Tentative 4 : réparation d'une réponse TRONQUÉE.
  // Les modèles à raisonnement (Gemini 2.5) consomment leur budget de
  // sortie en réflexion et peuvent s'arrêter en plein milieu du JSON.
  // Plutôt que de tout perdre, on coupe à la dernière structure complète
  // et on referme. Mieux vaut 5 pronostics que zéro.
  try {
    const repare = repairTruncatedJSON(raw.slice(raw.indexOf('{')));
    const data = JSON.parse(repare);
    console.warn(`   ⚠️  Réponse IA tronquée — JSON réparé (${data.events?.length ?? 0} event(s) récupéré(s))`);
    return data;
  } catch (e) {
    throw new Error(`JSON invalide après 4 tentatives: ${e.message}`);
  }
}

/**
 * Referme un JSON interrompu en cours d'écriture : on tronque à la
 * dernière valeur complète, puis on ferme les structures encore ouvertes.
 * @param {string} s  texte débutant par '{'
 * @returns {string}  JSON syntaxiquement valide
 */
export function repairTruncatedJSON(s) {
  // On ne coupe QUE sur une fermeture de structure ('}' ou ']'). Couper
  // ailleurs laisserait un objet à moitié écrit : un event sans
  // pronostic_principal serait inséré en base avec des colonnes vides.
  // Mieux vaut perdre le dernier match que d'enregistrer une coquille.
  let dansChaine = false, echap = false, coupe = -1;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (echap)      { echap = false; continue; }
    if (c === '\\') { echap = true;  continue; }
    if (c === '"')  { dansChaine = !dansChaine; continue; }
    if (dansChaine) continue;
    if (c === '}' || c === ']') coupe = i;
  }

  if (coupe === -1) throw new Error('Rien de récupérable dans la réponse tronquée');

  const tete = s.slice(0, coupe + 1);

  // Recalcule les structures encore ouvertes à la position de coupe
  const ouverts = [];
  dansChaine = false; echap = false;
  for (let i = 0; i < tete.length; i++) {
    const c = tete[i];
    if (echap)      { echap = false; continue; }
    if (c === '\\') { echap = true;  continue; }
    if (c === '"')  { dansChaine = !dansChaine; continue; }
    if (dansChaine) continue;
    if (c === '{' || c === '[') ouverts.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') ouverts.pop();
  }

  return tete + ouverts.reverse().join('');
}

// ══════════════════════════════════════════════
// RUN VICTOR — Analyse complète du jour
// ══════════════════════════════════════════════

/**
 * Lance l'analyse complète de Victor :
 * recherche web → JSON → sauvegarde DB.
 * @returns {Object} Données JSON parsées
 */
/**
 * Analyse complète du jour.
 *
 * @param {{onEtape?: (pourcentage:number, libelle:string) => Promise<void>}} [options]
 *   onEtape est appelé à chaque étape du pipeline. La valeur atterrit dans
 *   victor_jobs.progress : un job bloqué indique alors PRÉCISÉMENT où il
 *   coince. Jusqu'ici la colonne restait à 10 — « quelque part dans
 *   runVictor » — ce qui a coûté quatre diagnostics erronés cette semaine.
 */
export async function runVictor({ onEtape, majExistants = true } = {}) {
  console.log('\n🎙️  Victor démarre l\'analyse...\n');

  // Jamais bloquant : une étape de suivi ne doit pas faire échouer l'analyse.
  const etape = async (pct, libelle) => {
    console.log(`   ▸ [${String(pct).padStart(3)}%] ${libelle}`);
    if (onEtape) { try { await onEtape(pct, libelle); } catch { /* cosmétique */ } }
  };
  await etape(12, 'briefing');

  // ── Briefing contextuel ──────────────────────
  console.log('📋 Récupération du briefing...');
  const briefing = await getVictorBriefing();

  // ── Date du jour ─────────────────────────────
  const today = new Date();
  const dateStr = today.toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    timeZone: 'Europe/Paris'
  });
  const dateISO = today.toISOString().slice(0, 10);

  // ── Matchs réels du jour (sources factuelles, aucun LLM) ──────
  // Remplace l'ancienne découverte par googleSearch : quota Gemini
  // épuisé, et surtout Victor inventait des matchs inexistants.
  console.log('📡 Récupération des matchs réels du jour...');
  await etape(18, 'calendrier Odds API');
  // The Odds API couvre 45 compétitions (contre 13 pour football-data) et
  // son endpoint /events ne consomme aucun crédit — vérifié.
  const evenementsCotes = await getOddsEvents(dateISO).catch(() => []);
  await etape(22, 'matchs du jour (toutes sources)');
  const fixtures = await getFixturesOfDay(dateISO, { extra: evenementsCotes });

  // ── Un match « à venir » doit l'être VRAIMENT ────────────────────
  // Ce filtre ne testait que le statut déclaré par le fournisseur. Or ce
  // statut est toujours en retard : le 21/08, Corinthians vs Rosario avait
  // débuté à 02:30 et football-data ne l'avait toujours pas marqué FT à
  // 07:00 — le pronostic est parti à 07:02, sur un match terminé. Et le
  // 23/08, le job de 13h a publié Go Ahead vs Den Haag, commencé à 12:15.
  // Quatre pronostics sur seize, sur cinq jours, portaient sur des matchs
  // injouables. Pour un abonné, c'est indéfendable.
  //
  // Trois conditions désormais, dans l'ordre du plus sûr au moins sûr :
  //   1. le coup d'envoi est dans le futur (marge de sécurité comprise)
  //   2. le match appartient bien au jour analysé
  //   3. le fournisseur ne le déclare pas déjà terminé
  const maintenant = Date.now();
  const rejets_horaires = [];
  let horsCotes = 0;
  const aVenir = fixtures.filter(f => {
    if (f.status === 'FT' || f.status === 'LIVE') return false;

    // ── Un match qu'aucun bookmaker ne cote ne sera jamais publié ──
    // (EXIGER_COTE_MARCHE). Depuis le retour d'API-Football (02/10), le
    // calendrier compte 1 300 matchs par jour, Oberliga et 4e division
    // tchèque comprises : les garder noyait l'IA, et le secours API-Football
    // dépensait ses 8 ligues sur les plus fournies… donc les moins cotées.
    if (EXIGER_COTE_MARCHE && !sportDe(f)) { horsCotes++; return false; }

    // Sans horodatage exploitable, on ne peut RIEN affirmer. On écarte :
    // publier un pari sur un match dont on ignore l'heure est précisément
    // le risque qu'on cherche à supprimer.
    const debut = f.debutUTC ? new Date(f.debutUTC).getTime() : NaN;
    if (Number.isNaN(debut)) { rejets_horaires.push(`${f.match} (heure inconnue)`); return false; }

    if (debut - maintenant < MARGE_AVANT_COUP_ENVOI_MS) {
      rejets_horaires.push(`${f.match} (coup d'envoi ${f.heure || '?'}, déjà passé ou imminent)`);
      return false;
    }
    if (String(f.debutUTC).slice(0, 10) !== dateISO) {
      rejets_horaires.push(`${f.match} (programmé le ${String(f.debutUTC).slice(0, 10)})`);
      return false;
    }
    return true;
  });

  if (rejets_horaires.length > 0) {
    console.log(`   ⏱️  ${rejets_horaires.length} match(s) écarté(s) — hors de la fenêtre jouable :`);
    rejets_horaires.slice(0, 8).forEach(r => console.log(`      · ${r}`));
    if (rejets_horaires.length > 8) console.log(`      · … et ${rejets_horaires.length - 8} autre(s)`);
  }

  if (horsCotes > 0) console.log(`   🎯 ${horsCotes} match(s) écarté(s) : aucun bookmaker ne les cote (publication impossible)`);

  if (aVenir.length === 0) {
    console.warn(`⚠️  Aucun match à venir trouvé pour le ${dateISO} — analyse annulée`);
    return {
      date: dateISO,
      generated_at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }),
      events: [],
      raison: horsCotes > 0
        ? `aucun match coté par les bookmakers ce jour (${horsCotes} match(s) sans cotes écarté(s))`
        : 'aucun match disponible ce jour',
    };
  }

  // ── Contexte factuel : forme, classement, confrontations directes ──
  // Trois sources structurées qui remplacent l'ancienne « étape 2 » par
  // Google Search. Chaque chiffre est traçable, aucun n'est inventé.
  console.log('📊 Construction du contexte (forme, classement, H2H)...');
  // Fenêtre de temps stricte : au-delà, on renonce aux données
  // secondaires plutôt que d'attendre indéfiniment le quota football-data.
  demarrerBudgetSources(Number(process.env.BUDGET_SOURCES_MS || 90_000));

  await etape(30, 'indice de forme');
  const forme = await buildFormIndex(20).catch(() => new Map());

  const codesCompet = [...new Set(aVenir.map(f => f.codeCompet).filter(Boolean))];
  await etape(38, 'classement');
  const classement  = await getStandings(codesCompet).catch(() => new Map());

  // ── Secours : API-Football, pour les équipes que football-data ne couvre pas ──
  // Du 21/09 au 01/10, football-data ne renvoyait plus aucun match de la
  // saison en cours : forme et classement vides, et Victor muet onze jours.
  // On complète désormais avec API-Football, sans jamais écraser ce que
  // football-data a fourni. Voir getContexteApiFootball dans sources.js.
  const formeFootballData = forme.size;
  const classementFootballData = classement.size;
  let secours = null;
  if (couvertureContexte(aVenir, forme, classement).sansDonnees > 0) {
    await etape(40, 'secours API-Football');
    secours = await getContexteApiFootball(aVenir).catch(err => ({
      forme: new Map(), classement: new Map(), erreurs: [err.message], rapport: `échec : ${err.message}`,
    }));
    for (const [id, v] of secours.forme) if (!forme.has(id)) forme.set(id, v);
    for (const [id, v] of secours.classement) if (!classement.has(id)) classement.set(id, v);
  }

  // ── Second secours : ESPN, pour ce qui reste sans données ──
  // Le 02/10, API-Football n'a servi aucun match (plan gratuit) : 68 équipes
  // au programme, zéro documentée, Victor muet un douzième jour. ESPN a les
  // classements 2026-27 ; ses équipes sont rapprochées par le nom, dans la
  // seule ligue du match et sur un candidat unique. Voir victor/espn.js.
  let secoursEspn = null;
  if (couvertureContexte(aVenir, forme, classement).sansDonnees > 0) {
    await etape(42, 'secours ESPN');
    secoursEspn = await getContexteEspn(aVenir, forme, classement).catch(err => ({
      forme: new Map(), classement: new Map(), erreurs: [err.message], rapport: `échec : ${err.message}`,
    }));
    for (const [id, v] of secoursEspn.forme) if (!forme.has(id)) forme.set(id, v);
    for (const [id, v] of secoursEspn.classement) if (!classement.has(id)) classement.set(id, v);
  }
  // 4 et non 8 : chaque H2H coûte une requête football-data, et le
  // plafond de 10/min déclenchait une pause de ~54 s en pleine analyse.
  // Moins de temps passé dans le job = moins d'exposition à ce qui le tue.
  await etape(44, 'confrontations directes');
  const h2h         = await getH2H(aVenir, 4).catch(() => new Map());
  await etape(50, 'buteurs');
  const buteurs     = await getScorers(codesCompet).catch(() => new Map());
  await etape(56, 'cotes du marché');
  const cotes       = await getOdds(aVenir).catch(() => new Map());

  arreterBudgetSources();

  // ── Value de marché : le bon prix, sans IA ──
  // Calculée AVANT tout appel à l'IA, et indépendante des données de forme :
  // un matin sans forme ni classement peut quand même offrir des cotes au-
  // dessus du prix juste du consensus. Voir victor/valeur.js.
  const valeursMarche = detecterValeursMarche(aVenir, cotes);
  console.log(`   📈 Value de marché : ${valeursMarche.length} cote(s) au-dessus du prix juste du consensus`);

  // ── Ce que l'IA analyse : des matchs cotés, documentés d'abord, plafonnés ──
  // Sans plafond, le prompt aurait porté sur des centaines de matchs : réponse
  // tronquée ou vide. Un match sans cote sera rejeté de toute façon.
  const aAnalyser = (EXIGER_COTE_MARCHE ? aVenir.filter(f => f.fixtureId != null && cotes.has(f.fixtureId)) : aVenir)
    .map(f => ({ f, doc: aDesDonnees(f.homeId, forme, classement) + aDesDonnees(f.awayId, forme, classement) }))
    .sort((a, b) => b.doc - a.doc)
    .slice(0, MAX_MATCHS_IA)
    .map(x => x.f);
  console.log(`   🎯 À analyser : ${aAnalyser.length} match(s) coté(s)${aVenir.length > aAnalyser.length ? ` sur ${aVenir.length}` : ''}`);
  if (aAnalyser.length === 0) {
    return {
      date: dateISO,
      generated_at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }),
      events: [],
      valeurs_marche: valeursMarche,
      raison: `aucune cote de marché obtenue pour les ${aVenir.length} match(s) coté(s) au calendrier (quota The Odds API ?)`,
    };
  }

  // ── Couverture du contexte : la vraie raison d'un matin vide ──
  // Sans aucune donnée, prompt.js:30 interdit tout pari : l'IA renverra une
  // liste vide, quel que soit le modèle. On s'arrête AVANT de l'appeler, et
  // la raison annoncée — reprise telle quelle dans l'alerte Telegram par
  // prematchWorker — désigne les sources, pas le modèle. Pendant onze jours,
  // l'alerte a dit « aucun pronostic produit par l'IA » : elle accusait le
  // seul composant qui fonctionnait.
  const couverture = couvertureContexte(aAnalyser, forme, classement);
  const etatSources = `football-data : forme ${formeFootballData} équipe(s), classement ${classementFootballData}`
    + ` · secours API-Football : ${secours ? secours.rapport : 'non sollicité'}`
    + ` · secours ESPN : ${secoursEspn ? secoursEspn.rapport : 'non sollicité'}`;
  console.log(`   📋 Couverture : ${couverture.avecDonnees}/${couverture.equipes} équipe(s) documentée(s) — ${etatSources}`);
  // Gardé dans le résultat du job : du 10 au 19/11, la couverture est tombée
  // à quelques équipes sur des dizaines, et la base ne disait pas QUELLE
  // source avait lâché — le détail n'existait que dans les logs Render.
  const sources = {
    footballData: { forme: formeFootballData, classement: classementFootballData },
    apiFootball: secours ? String(secours.rapport || '').slice(0, 160) : null,
    apiFootballErreur: derniereErreurApiFootball(),
    espn: secoursEspn ? String(secoursEspn.rapport || '').slice(0, 160) : null,
  };

  if (couverture.avecDonnees === 0) {
    console.warn(`⚠️  Aucune donnée de forme ni de classement — analyse annulée, IA non appelée`);
    return {
      date: dateISO,
      generated_at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }),
      events: [],
      valeurs_marche: valeursMarche,
      couverture,
      sources,
      raison: `sources de données vides : aucune forme ni aucun classement pour les ${couverture.equipes} équipe(s) du jour`
        + ` (${etatSources}). L'IA n'a pas été appelée`,
    };
  }
  await etape(62, 'mise en forme du contexte');
  const matchsReels = formatFixturesForPrompt(aAnalyser, { forme, classement, h2h, buteurs, cotes });

  // ── Patterns, filtrés sur les matchs du jour ─────────────────
  // Chargés APRÈS les matchs : injecter les patterns de la Bundesliga
  // un soir où seul le Brésil joue n'apporte que du bruit.
  console.log('🧠 Chargement des patterns pertinents...');
  await etape(68, 'patterns');
  let patternsTexte = 'Aucun pattern historique significatif pour les matchs du jour.';
  try {
    const competitions = [...new Set(aAnalyser.map(f => `Match de ${f.competition}`))];
    const equipes      = [...new Set(aAnalyser.flatMap(f => [f.home, f.away]).filter(Boolean))];

    const { rows: patternsActifs } = await query(
      `SELECT nom, type, sport, equipe_a, equipe_b,
              condition_trigger, pattern_observe,
              taux_confirmation, pari_suggere, fiabilite
       FROM ps_victor_patterns
       WHERE actif = true
         AND taux_confirmation >= 55
         AND (condition_trigger = ANY($1) OR equipe_a = ANY($2))
       ORDER BY
         CASE fiabilite WHEN 'Fort' THEN 1 WHEN 'Moyen' THEN 2 ELSE 3 END,
         taux_confirmation DESC
       LIMIT 20`,
      [competitions, equipes]
    );

    if (patternsActifs.length > 0) {
      const result = {
        h2h: patternsActifs.filter(p => p.type === 'H2H'),
        situationnels: patternsActifs.filter(p => p.type !== 'H2H'),
        signal_fort: patternsActifs.filter(p => parseFloat(p.taux_confirmation) >= 70),
      };
      patternsTexte = formatPatternsForVictor(result);
      console.log(`   ✅ ${patternsActifs.length} pattern(s) pertinent(s) (${result.signal_fort.length} signal(s) fort(s))`);
    } else {
      console.log('   ℹ️  Aucun pattern applicable aux matchs du jour');
    }
  } catch (err) {
    console.warn('   ⚠️  Patterns non disponibles:', err.message);
  }

  // ── Message utilisateur ──────────────────────
  const userMessage = `Nous sommes le ${dateStr}.

${briefing}

${patternsTexte}

══ MATCHS RÉELS DU ${dateStr} ══
Cette liste provient d'APIs sportives officielles. Elle est exhaustive et vérifiée.

${matchsReels}

⚠️ RÈGLES ABSOLUES :
- N'analyse QUE des matchs de la liste ci-dessus. N'en invente AUCUN autre.
- Reprends les noms d'équipes EXACTEMENT tels qu'écrits ci-dessus.
- Si la forme d'une équipe n'est pas fournie, ne l'invente pas : n'inclus pas ce match.
- Sélectionne AU MAXIMUM ${Math.min(aAnalyser.length, 4)} matchs — les plus solides uniquement.
  Moins de paris de meilleure qualité vaut mieux qu'une liste complète.

Lance l'analyse complète et retourne le JSON. Réponds UNIQUEMENT avec ce JSON :
{
  "date": "YYYY-MM-DD",
  "generated_at": "HH:MM",
  "events": [{
    "sport": "",
    "competition": "",
    "match": "",
    "equipe_a": "",
    "equipe_b": "",
    "heure": "",
    "enjeu": "",
    "contexte": "",
    "forme_equipe_a": "",
    "forme_equipe_b": "",
    "stats_cles": [],
    "analyse_tactique": "",
    "pari_code": "",
    "pronostic_principal": "",
    "probabilite": 0.00,
    "cote_estimee": 0.00,
    "confiance": "",
    "confiance_score": 0,
    "value_bet": "",
    "cote_value": 0.00,
    "pari_a_eviter": "",
    "score_predit": "",
    "impact_enjeu_motivation": 3,
    "analyse_courte": "",
    "phrase_signature": ""
  }],
  "combine_victor": {
    "selections": ["Telstar vs Sparta : Plus de 2.5 buts", "Wolves vs Blackburn : Plus de 2.5 buts"],
    "cote_combinee": 0.00,
    "justification": "",
    "risque": ""
  },
  "verdict_journee": ""
}`;

  // ── Appel Claude ─────────────────────────────
  console.log(`🤖 Analyse IA de ${aAnalyser.length} match(s) réel(s)...`);
  await etape(75, `appel IA (${aAnalyser.length} matchs)`);
  let claudeResp;
  try {
    // Versions allégées pour Groq (voir callAI) : les matchs les mieux
    // documentés d'abord, sans briefing ni patterns.
    const versionCourte = (n) => userMessage
      .replace(briefing, () => '')
      .replace(patternsTexte, () => '')
      .replace(matchsReels, () => formatFixturesForPrompt(aAnalyser.slice(0, n), { forme, classement, h2h, buteurs, cotes }));
    const messagesGroq = MATCHS_GROQ.filter(n => n < aAnalyser.length).map(versionCourte);
    claudeResp = await callAI(VICTOR_PROMPT, userMessage, 8000, { messagesGroq });
  } catch (err) {
    console.error('❌ Erreur IA API:', err.message);
    throw err;
  }
  await etape(88, 'contrôle qualité des pronostics');

  // ── Parse JSON ───────────────────────────────
  console.log('🔍 Extraction du JSON...');
  let victorData;
  try {
    victorData = extractJSON(claudeResp); // claudeResp = { source, data } — extractJSON gère le wrapper
  } catch (err) {
    console.error('❌ Impossible de parser la réponse JSON:', err.message);
    console.error('   Réponse brute:', JSON.stringify(claudeResp?.data).slice(0, 500));
    throw err;
  }

  // ── Portillon de validation ──────────────────
  // Un pronostic que evalPronostic() ne sait pas trancher ne pourra
  // JAMAIS être noté : il polluerait le taux de réussite sans jamais le
  // faire bouger. On le rejette ici plutôt que de le découvrir dans un
  // audit six mois plus tard.
  const moteur      = claudeResp?.source || 'inconnu';
  const clesReelles = new Set(aAnalyser.map(f => `${normalizeTeam(f.home)}|${normalizeTeam(f.away)}`));
  const bruts       = victorData.events || [];
  const events      = [];
  const rejets      = [];

  for (const brut of bruts) {
    // Le code fait foi ; le libellé en est dérivé. Si le modèle a répondu
    // en texte libre, on tente la traduction avant de valider.
    const ev = normaliserPari(brut);
    const motifs = validerEvent(ev, clesReelles);
    if (motifs.length > 0) { rejets.push({ match: ev?.match || '(sans nom)', motifs }); continue; }

    const conf = confianceDepuisProba(ev.probabilite);
    if (conf) Object.assign(ev, conf);

    // ── Value calculée, pas déclarée ──────────────────────────
    // Le modèle fournit une probabilité ; la cote vient du marché.
    // value = p × cote − 1. Une value négative signifie que le pari
    // est perdant sur la durée, même s'il a des chances de passer.
    // Les DEUX équipes d'abord. L'ancienne recherche acceptait une seule
    // équipe : le premier match dont le domicile OU l'extérieur
    // correspondait gagnait, et sa cote, son heure et sa compétition
    // étaient collées sur le pronostic. Une seule équipe ne sert plus que
    // de repli, et seulement si elle désigne un match unique.
    const na = normalizeTeam(ev.equipe_a || ''), nb = normalizeTeam(ev.equipe_b || '');
    const exacts = aAnalyser.filter(f => normalizeTeam(f.home) === na && normalizeTeam(f.away) === nb);
    const inverses = aAnalyser.filter(f => normalizeTeam(f.home) === nb && normalizeTeam(f.away) === na);
    const partiels = aAnalyser.filter(f => normalizeTeam(f.home) === na || normalizeTeam(f.away) === nb);
    const fx = exacts.length === 1 ? exacts[0]
             : inverses.length === 1 ? inverses[0]
             : partiels.length === 1 ? partiels[0]
             : null;

    // ── L'heure vient de la source, pas du modèle ──────────────────
    // Le schéma du prompt demande un champ "heure" au modèle, et c'est
    // cette valeur qu'on enregistrait. Un fait vérifiable n'a rien à
    // faire entre les mains d'un LLM : même quand il recopie fidèlement,
    // il peut se tromper d'un chiffre, et personne ne s'en apercevra.
    // Même principe que la cote, calculée et non déclarée.
    if (fx?.heure) ev.heure = fx.heure;

    // Même raison pour la compétition. Le 01/09, West Ham vs
    // Wolverhampton — un match de Premier League — a été publié sous
    // l'étiquette « Championship » parce que le modèle l'avait écrit
    // ainsi. La source, elle, sait de quelle compétition il s'agit.
    if (fx?.competition) ev.competition = fx.competition;

    const cotesDuMatch = fx?.fixtureId ? cotes.get(fx.fixtureId) : null;
    const vb = cotesDuMatch ? evaluerValue(ev, cotesDuMatch) : null;

    // ── L'origine de la cote est enregistrée, pas seulement sa valeur ──
    // Sans marché en face, le chiffre affiché est écrit par le modèle et
    // n'est contrôlé que sur sa plausibilité. Le présenter comme une cote
    // de bookmaker serait donner une invention pour un fait. On le dit.
    ev.cote_confirmee = Boolean(vb);

    // ── Un marché disponible doit être utilisé ────────────────────────
    // Si on a les cotes de ce match mais qu'aucune ne correspond au pari
    // proposé, c'est que le modèle a choisi une ligne que personne ne cote.
    // Le 31/08, les quatre pronostics étaient des « Under 3.5 » et
    // « Over 1.5 » alors que sept matchs étaient cotés : The Odds API ne
    // publie que la ligne principale du bookmaker, 2.5 buts au football.
    // Le calcul de value — le garde-fou censé écarter les paris perdants
    // sur la durée — était donc contourné sur 53 % de l'historique.
    //
    // On rejette ici plutôt que de publier un pari non arbitré. Les matchs
    // SANS aucune cote gardent le droit de passer : c'est le sens de
    // cote_confirmee=false et de la mention affichée à l'abonné.
    // ── Plus de cote inventée ──────────────────────────────────────
    // Un match sans aucune cote de marché était publié avec une cote écrite
    // par l'IA. Audit du 02/10 : ces pronostics « passaient » à 80 % contre
    // 56 % pour les cotes réelles — l'IA choisissait des paris faciles et
    // leur donnait le prix qu'elle voulait. Invérifiable, donc invendable.
    if (!cotesDuMatch && EXIGER_COTE_MARCHE) {
      rejets.push({ match: ev.match, motifs: ['aucune cote de marché pour ce match : prix invérifiable'] });
      continue;
    }

    if (cotesDuMatch && !vb) {
      rejets.push({
        match: ev.match,
        // Ne lister que les marchés RÉELLEMENT cotés : agregerEvenement
        // pose toujours les trois clés 1X2, à null quand aucun bookmaker
        // ne les fournit. Les afficher ferait croire à une ligne
        // disponible et enverrait le diagnostic dans le mur.
        motifs: [`pari "${ev.pari_code}" non coté par le marché (lignes disponibles : ${
          Object.entries(cotesDuMatch.marches || {}).filter(([, c]) => c).map(([k]) => k).join(', ') || 'aucune'
        })`],
      });
      continue;
    }

    // ── La cote du value bet aussi vient du marché ────────────────
    // Le pari secondaire était publié avec une cote écrite par le modèle
    // et jamais confrontée à quoi que ce soit — le même défaut que le
    // pari principal avait avant aujourd'hui, simplement déplacé d'une
    // ligne. Le 01/09, les trois value bets portaient des cotes
    // (1.87, 1.73, 2.74) qu'aucune source ne confirmait.
    //
    // Le modèle écrit ce champ en CODE (« 1X2:HOME »), parfois en texte
    // libre sur d'anciens formats : on gère les deux. Si le marché ne
    // cote pas ce pari, on retire le value bet plutôt que d'afficher un
    // chiffre inventé à côté d'une cote principale, elle, vérifiée.
    if (cotesDuMatch?.marches && ev.value_bet && !/^\s*(aucun|no bet|n\/a)\s*$/i.test(ev.value_bet)) {
      const cleVb  = cotesDuMatch.marches[ev.value_bet] != null
        ? ev.value_bet
        : cleMarche(ev.value_bet, ev.equipe_a, ev.equipe_b);
      const coteVb = cleVb ? cotesDuMatch.marches[cleVb] : null;
      if (coteVb) {
        ev.cote_value = coteVb;
      } else {
        ev.value_bet  = 'aucun';
        ev.cote_value = null;
      }
    }

    // ── Prix juste du marché, et cote minimum à jouer ──
    // La probabilité de l'IA n'est pas calibrée face au marché (CLV −4,7 %).
    // Celle du consensus, marge retirée par la méthode de la puissance, est
    // la meilleure estimation mesurée. En dessous de cette cote, le pari
    // est perdant sur la durée : c'est le seuil donné à l'abonné.
    const pj = cotesDuMatch ? prixJuste(cotesDuMatch, ev.pari_code) : null;
    if (pj) {
      ev.proba_juste = Number(pj.probaJuste.toFixed(4));
      ev.cote_juste  = Number(pj.coteJuste.toFixed(2));
    }

    // ── Règle du marché (29/10) ────────────────────────────────────
    // Avant : la value se calculait avec la probabilité que l'IA s'attribue
    // et la cote MOYENNE des bookmakers. Mesuré le 29/10 sur 91 paris face à
    // la clôture Betfair : publiés 5,3 % SOUS le juste prix, 13 % seulement
    // au-dessus, et aucun mouvement du marché dans leur sens. L'IA n'est pas
    // calibrée ; le consensus des bookmakers l'est.
    // Désormais : publié seulement si la MEILLEURE cote réellement touchée
    // (commission des bourses retirée) dépasse le juste prix du consensus.
    // C'est la règle des values de marché (CLV +3,9 % sur six saisons en
    // test ; en réel, mesurée en continu par prono/clv-valeurs.js : −3,3 %
    // le 29/10 tant que les bourses de paris étaient candidates, d'où leur
    // exclusion dans victor/odds.js).
    if (vb) {
      const r = regleDuMarche(ev, cotesDuMatch);
      if (!r.ok) {
        rejets.push({ match: ev.match, motifs: [r.motif] });
        continue;
      }
      ev.cote_estimee   = r.cote;             // cote réellement touchée : c'est elle qui est notée
      ev.cote_max       = r.coteAffichee;     // affichée chez le bookmaker
      ev.bookmaker_max  = r.bookmaker;
      ev.value_calculee = r.valeur;
      ev.proba_marche   = r.probaJuste;
    }

    events.push(ev);
  }

  if (rejets.length > 0) {
    console.warn(`\n🚫 ${rejets.length} pronostic(s) rejeté(s) :`);
    rejets.forEach(r => console.warn(`   • ${r.match} — ${r.motifs.join(' ; ')}`));
  }

  // ── Sauvegarde PostgreSQL ────────────────────
  await etape(94, `sauvegarde de ${events.length} pronostic(s)`);
  console.log(`\n💾 Sauvegarde de ${events.length} pronostic(s) en DB (moteur: ${moteur})...`);

  // Distingue ce qui est réellement ÉCRIT de ce qui existait déjà.
  // Le job du soir n'a pas à rediffuser les pronostics du matin, mais
  // il doit annoncer ceux qu'il ajoute — sans quoi un abonné ne les
  // reçoit jamais (constaté le 14/08 : Sporting CP ajouté à 13h20,
  // jamais communiqué).
  const nouveaux = [];

  // Un match ne se publie qu'une fois par jour, QUEL QUE SOIT l'ordre des
  // équipes. L'index unique porte sur le libellé « A vs B » : le 15/10,
  // le job de 7h a publié « Juventus vs Celta Vigo » (victoire Celta) et
  // celui de 13h « Celta Vigo vs Juventus » (victoire Juventus), deux
  // pronos contradictoires sur un même match. On compare la paire.
  //
  // Et on la compare avec les mêmes règles que l'appariement des scores :
  // le 21/11, « Norwich City vs Cardiff City » (7h) et « Norwich vs
  // Cardiff » (13h) sont passés tous les deux, la comparaison exacte des
  // noms ne reconnaissant pas le même match. Deux pronos, comptés deux fois.
  const dejaPublies = [];          // { a, b } normalisés, dans le sens publié
  const ecartes = new Set();       // écartés car déjà publiés sous un autre libellé : ni diffusés ni comptés
  try {
    const { rows } = await query(
      `SELECT equipe_a, equipe_b FROM ps_pronostics WHERE date = $1`, [dateISO]);
    for (const r of rows) noterPublie(dejaPublies, r.equipe_a, r.equipe_b);
  } catch (err) {
    console.warn(`   ⚠️  Pronos déjà publiés illisibles : ${err.message}`);
  }

  for (const ev of events) {
    const publie = dejaPublie(dejaPublies, ev.equipe_a, ev.equipe_b);
    // Le job de 13h ne touche jamais au matin ; celui de 7h peut mettre à
    // jour son propre prono (même libellé), jamais en créer un second, ni
    // à l'envers ni sous un autre nom d'équipe.
    const memeLibelle = publie?.sens === 'meme' && publie.exact;
    if (publie && (!majExistants || !memeLibelle)) {
      const pourquoi = publie.sens === 'inverse' ? ' dans l\'autre sens'
        : !publie.exact ? ` sous un autre nom (${publie.libelle})` : ' ce matin';
      console.log(`   ↩️  ${ev.match} — déjà publié${pourquoi}, ignoré`);
      if (!memeLibelle) ecartes.add(ev);
      continue;
    }
    try {
      const { rows: ecrit } = await query(
        `INSERT INTO ps_pronostics
          (date, sport, competition, match, equipe_a, equipe_b, heure,
           enjeu, contexte, forme_equipe_a, forme_equipe_b, infirmerie,
           stats_cles, analyse_tactique, pronostic_principal, cote_estimee,
           confiance, value_bet, cote_value, pari_a_eviter, score_predit,
           confiance_score, analyse_courte, phrase_signature, pari_code,
           cote_confirmee, moteur, modele)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                 $17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
         -- Un seul pronostic par match et par jour (migration 010).
         -- Les jobs de 7h et de 13h analysent tous deux la journée : sans
         -- cette clause, le second insérait un doublon et un pari gagnant
         -- comptait DEUX victoires.
         --
         -- majExistants=false pour le job de 13h : le pronostic du matin a
         -- déjà été DIFFUSÉ sur Telegram. Le réécrire ferait diverger ce
         -- que l'abonné a reçu de ce qui sera noté. Constaté le 13/08 :
         -- message « cote 1.23, pas de value bet », base « cote 1.42,
         -- value bet Victoire Mirassol ». Ce qui est publié fait foi.
         ON CONFLICT (date, lower(regexp_replace(match, '\\s+', ' ', 'g')))
         ${majExistants ? 'DO UPDATE SET' : 'DO NOTHING'}
         ${majExistants ? `
           pronostic_principal = EXCLUDED.pronostic_principal,
           cote_estimee        = EXCLUDED.cote_estimee,
           confiance           = EXCLUDED.confiance,
           confiance_score     = EXCLUDED.confiance_score,
           value_bet           = EXCLUDED.value_bet,
           cote_value          = EXCLUDED.cote_value,
           pari_a_eviter       = EXCLUDED.pari_a_eviter,
           score_predit        = EXCLUDED.score_predit,
           analyse_courte      = EXCLUDED.analyse_courte,
           analyse_tactique    = EXCLUDED.analyse_tactique,
           phrase_signature    = EXCLUDED.phrase_signature,
           pari_code           = EXCLUDED.pari_code,
           cote_confirmee      = EXCLUDED.cote_confirmee,
           moteur              = EXCLUDED.moteur,
           modele              = EXCLUDED.modele,
           updated_at          = NOW()
         WHERE ps_pronostics.resultat_reel IS NULL` : ''}
         RETURNING id`,
        [
          dateISO,
          ev.sport        || null,
          ev.competition  || null,
          ev.match        || null,
          ev.equipe_a     || null,
          ev.equipe_b     || null,
          ev.heure        || null,
          ev.enjeu        || null,
          ev.contexte     || null,
          ev.forme_equipe_a  || null,
          ev.forme_equipe_b  || null,
          ev.infirmerie      || null,
          JSON.stringify(ev.stats_cles || []),
          ev.analyse_tactique    || null,
          ev.pronostic_principal || null,
          ev.cote_estimee || (ev.cote_estimee_min && ev.cote_estimee_max ? (ev.cote_estimee_min + ev.cote_estimee_max) / 2 : null),
          ev.confiance           || null,
          ev.value_bet           || null,
          ev.cote_value || (ev.cote_value_min && ev.cote_value_max ? (ev.cote_value_min + ev.cote_value_max) / 2 : null),
          ev.pari_a_eviter       || null,
          ev.score_predit        || null,
          ev.confiance_score     || null,
          ev.analyse_courte      || null,
          ev.phrase_signature    || null,
          ev.pari_code           || null,
          // Booléen brut : `|| null` transformerait false en NULL, et on
          // perdrait justement l'information qu'on cherche à conserver.
          ev.cote_confirmee ?? null,
          // Quel moteur a écrit ce prono : sans lui, impossible de comparer
          // Gemini et Groq (l'analyse du 29/10 n'en trouvait aucun).
          moteur === 'inconnu' ? null : String(moteur).slice(0, 24),
          modeleDuMoteur(moteur),
        ]
      );
      // Aucune ligne renvoyée = ON CONFLICT DO NOTHING, le pronostic
      // existait déjà et a été publié plus tôt.
      noterPublie(dejaPublies, ev.equipe_a, ev.equipe_b);
      // Le prix du marché de ce prono (migration 016) : sans lui, impossible
      // de régler l'écart minimum à exiger, ni de montrer la chance selon le
      // marché dans l'app. Jamais bloquant pour la publication.
      const prix = ecrit.length ? prixMarcheAEnregistrer(ev) : null;
      if (prix) {
        await query(
          `INSERT INTO ps_pronostics_marche (prono_id, date, proba_juste, cote_juste, valeur, cote_affichee, bookmaker)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (prono_id) DO UPDATE SET
             proba_juste = EXCLUDED.proba_juste, cote_juste = EXCLUDED.cote_juste, valeur = EXCLUDED.valeur,
             cote_affichee = EXCLUDED.cote_affichee, bookmaker = EXCLUDED.bookmaker, updated_at = NOW()`,
          [ecrit[0].id, dateISO, prix.proba_juste, prix.cote_juste, prix.valeur, prix.cote_affichee, prix.bookmaker],
        ).catch(err => console.warn(`   ⚠️  Prix du marché non enregistré (${ev.match}) : ${err.message}`));
      }
      if (ecrit.length > 0) {
        nouveaux.push(ev);
        console.log(`   ✅ ${ev.match} — ${ev.pronostic_principal} (${ev.confiance})`);
      } else {
        console.log(`   ↩️  ${ev.match} — déjà publié ce matin, inchangé`);
      }
    } catch (err) {
      console.error(`   ❌ Erreur sauvegarde "${ev.match}":`, err.message);
    }
  }

  if (ecartes.size) events.splice(0, events.length, ...events.filter(e => !ecartes.has(e)));
  console.log(`\n✅ Victor a généré ${events.length} pronostic(s) exploitable(s)\n`);

  // events = uniquement les pronostics validés : le broadcast Telegram
  // et le compteur du job doivent refléter ce qui est réellement en base.
  return {
    ...victorData,
    events,
    nouveaux,   // réellement écrits : c'est ce que le job du soir diffuse
    valeurs_marche: valeursMarche,
    moteur,
    rejets,
    raison: events.length === 0
      ? (rejets.length > 0
          ? `${rejets.length} pronostic(s) rejeté(s) au contrôle qualité`
          : `aucun pronostic produit par l'IA (données disponibles pour ${couverture.avecDonnees}/${couverture.equipes} équipe(s))`)
      : undefined,
    couverture,
    sources,
  };
}

// ══════════════════════════════════════════════
// CHECK RESULTS — Vérification post-match
// ══════════════════════════════════════════════

/**
 * Pour chaque pronostic du jour sans résultat,
 * demande à Claude de chercher le score réel.
 */
// ── Helpers checkResults ─────────────────────

// La récupération des scores vit désormais dans victor/sources.js
// (getResultsOfDay) : multi-sources, avec détection des refus HTTP 200.

/**
 * Normalise un nom d'équipe pour la comparaison : minuscules, sans accents, sans ponctuation.
 */
// ⚠️ NE PAS confondre avec normalizeTeam() de victor/sources.js, qui
// retire en plus les suffixes de club (FC, de, of…). Celui-ci est
// calibré pour TEAM_ALIASES et teamsMatch ci-dessous : le modifier
// casserait la table d'alias. Tout ce qui compare des équipes DANS
// core.js doit utiliser cette version-ci, exclusivement.
export function normalizeTeam(name = '') {
  return name
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

// Alias noms officiels ↔ noms courants pour les sélections nationales
const TEAM_ALIASES = new Map([
  ['usa',             ['united states', 'etats unis', 'us mens']],
  ['united states',   ['usa', 'etats unis', 'us mens national']],
  ['south korea',     ['korea republic', 'republic of korea']],
  ['korea republic',  ['south korea', 'republic of korea']],
  ['ivory coast',     ['cote d ivoire', 'cote divoire']],
  ['cote d ivoire',   ['ivory coast', 'cote divoire']],
  ['iran',            ['ir iran']],
  ['ir iran',         ['iran']],
  ['czech republic',  ['czechia', 'republique tcheque']],
  ['czechia',         ['czech republic']],
  ['north macedonia', ['macedonia']],
  ['dr congo',        ['rd congo', 'drc', 'congo dr', 'democratic republic of congo']],
  ['rd congo',        ['dr congo', 'drc', 'congo dr']],
  ['cape verde',      ['cap vert']],
  ['guinea bissau',   ['guinee bissau']],
  ['trinidad',        ['trinidad and tobago', 'trinidad tobago']],
  ['trinidad and tobago', ['trinidad', 'trinidad tobago']],
]);

/**
 * Teste si deux noms d'équipes normalisés désignent la même équipe.
 * 3 passes : égalité exacte → substring (≥4 chars) → alias → overlap tokens.
 */
// Force de l'appariement, du plus sûr au plus faible. Sert à départager
// plusieurs candidats : un match exact bat toujours une ressemblance.
const APP_EXACT = 3, APP_ALIAS = 2, APP_FLOU = 1, APP_AUCUN = 0;

/**
 * Force de la correspondance entre deux noms normalisés.
 * @returns {0|1|2|3}
 */
function forceAppariement(a, b) {
  if (!a || !b) return APP_AUCUN;
  if (a === b) return APP_EXACT;

  // Alias explicites (bidirectionnels) : « usa » ↔ « united states ».
  if (TEAM_ALIASES.get(a)?.includes(b)) return APP_ALIAS;
  if (TEAM_ALIASES.get(b)?.includes(a)) return APP_ALIAS;

  // Sous-chaîne — mais le plus court doit représenter l'ESSENTIEL du plus
  // long. Sans ce ratio, « milan » était accepté comme « inter milan » :
  // les deux clubs de la ville devenaient interchangeables. 0.6 laisse
  // passer les abréviations réelles et rejette les préfixes de club.
  const court = a.length <= b.length ? a : b;
  const long  = a.length >  b.length ? a : b;
  if (court.length >= 4 && long.includes(court) && court.length / long.length >= 0.6) {
    return APP_FLOU;
  }

  // Recouvrement de tokens significatifs. Le seuil est STRICTEMENT
  // supérieur à 0.5 : à 0.5 pile, deux noms de deux mots partageant le
  // premier passaient — « manchester united » valait « manchester city »,
  // « real madrid » valait « real sociedad ». Vérifié le 03/09 : 5 faux
  // positifs sur 7 cas testés. Les alias couvrent les cas légitimes que
  // ce durcissement écarte (« south korea » ↔ « korea republic »).
  const tokA = a.split(' ').filter(t => t.length >= 4);
  const tokB = b.split(' ').filter(t => t.length >= 4);
  if (tokA.length > 0 && tokB.length > 0) {
    const communs = tokA.filter(t => tokB.includes(t));
    if (communs.length / Math.min(tokA.length, tokB.length) > 0.5) return APP_FLOU;
  }

  return APP_AUCUN;
}

/** Conservée pour la lisibilité des appelants : deux noms se correspondent-ils ? */
function teamsMatch(a, b) {
  return forceAppariement(a, b) > APP_AUCUN;
}

/** Clé d'un match indépendante de l'ordre des équipes. Pur. */
export function clePaire(a, b) {
  const na = normalizeTeam(a || ''), nb = normalizeTeam(b || '');
  return na && nb ? [na, nb].sort().join('|') : null;
}

/**
 * Ce qu'on garde du prix du marché d'un prono (table ps_pronostics_marche),
 * ou null s'il n'a pas de juste prix. La marge (valeur) n'existe que sur une
 * cote confirmée par le marché : cote touchée × chance juste − 1. Pur.
 */
export function prixMarcheAEnregistrer(ev = {}) {
  const p = Number(ev.proba_juste ?? ev.proba_marche);
  if (!(p > 0 && p < 1)) return null;
  const cote = Number(ev.cote_estimee);
  const confirmee = ev.cote_confirmee !== false && cote > 1;
  const valeur = Number.isFinite(Number(ev.value_calculee)) && ev.value_calculee !== null
    ? Number(ev.value_calculee) : confirmee ? cote * p - 1 : null;
  return {
    proba_juste: Number(p.toFixed(5)),
    cote_juste: Number((Number(ev.cote_juste) > 1 ? Number(ev.cote_juste) : 1 / p).toFixed(3)),
    valeur: valeur == null ? null : Number(valeur.toFixed(4)),
    cote_affichee: Number(ev.cote_max) > 1 ? Number(Number(ev.cote_max).toFixed(3)) : null,
    bookmaker: ev.bookmaker_max ? String(ev.bookmaker_max).slice(0, 80) : null,
  };
}

/** Ajoute un match publié à la liste des déjà publiés du jour. */
export function noterPublie(publies, a, b) {
  const na = normalizeTeam(a || ''), nb = normalizeTeam(b || '');
  if (na && nb) publies.push({ a: na, b: nb, libelle: `${a} vs ${b}` });
}

/**
 * Le match (a, b) a-t-il déjà été publié ce jour ? Les deux équipes doivent
 * correspondre (mêmes règles que l'appariement des scores : « Norwich » vaut
 * « Norwich City », « Manchester City » ne vaut pas « Manchester United »).
 * @returns {null | {sens: 'meme'|'inverse', exact: boolean, libelle: string}}
 *   exact : même libellé à la normalisation près (le prono peut être mis à jour).
 * Pur.
 */
export function dejaPublie(publies, a, b) {
  const na = normalizeTeam(a || ''), nb = normalizeTeam(b || '');
  if (!na || !nb) return null;
  let trouve = null;
  for (const p of publies) {
    if (na === p.a && nb === p.b) return { sens: 'meme', exact: true, libelle: p.libelle };
    if (!trouve && teamsMatch(na, p.a) && teamsMatch(nb, p.b)) trouve = { sens: 'meme', exact: false, libelle: p.libelle };
    if (!trouve && teamsMatch(na, p.b) && teamsMatch(nb, p.a)) trouve = { sens: 'inverse', exact: false, libelle: p.libelle };
  }
  return trouve;
}

/**
 * Le match retrouvé est-il dans l'autre sens que le prono ? Le score doit
 * alors être lu à l'envers : un code 1X2:HOME désigne l'équipe A du prono,
 * pas l'équipe qui reçoit dans la source. Pur.
 */
export function estInverse(pronoMatch, fixture) {
  const [a, b] = String(pronoMatch || '').split(/\s+vs\.?\s+/i).map(normalizeTeam);
  if (!a || !b || !fixture) return false;
  const dom = normalizeTeam(fixture.home || ''), ext = normalizeTeam(fixture.away || '');
  const droit = Math.min(forceAppariement(dom, a), forceAppariement(ext, b));
  const invers = Math.min(forceAppariement(dom, b), forceAppariement(ext, a));
  return invers > droit;
}

/**
 * Tente de matcher un pronostic DB (string "TeamA vs TeamB") avec un
 * match normalisé de victor/sources.js. Retourne le match ou null.
 */
export function matchFixture(pronoMatch, fixtures, { onAmbigu = null } = {}) {
  const parts = String(pronoMatch || '').split(/\s+vs\.?\s+/i);
  if (parts.length < 2) return null;
  const [a, b] = parts.map(normalizeTeam);

  // On note CHAQUE candidat au lieu de prendre le premier qui passe.
  // L'ancienne version renvoyait fixtures.find(...) : si deux rencontres
  // du jour correspondaient, elle en choisissait une au hasard de l'ordre
  // de collecte, et écrivait son score sur le pronostic.
  const candidats = [];
  for (const f of fixtures) {
    const dom = normalizeTeam(f.home || '');
    const ext = normalizeTeam(f.away || '');

    const droit  = Math.min(forceAppariement(dom, a), forceAppariement(ext, b));
    const invers = Math.min(forceAppariement(dom, b), forceAppariement(ext, a));
    const score  = Math.max(droit, invers);

    if (score > APP_AUCUN) candidats.push({ fixture: f, score });
  }

  if (candidats.length === 0) return null;

  const meilleur = Math.max(...candidats.map(c => c.score));
  const exaequo  = candidats.filter(c => c.score === meilleur);

  // ── Refus de régler en cas d'ambiguïté ────────────────────────────
  // Deux rencontres du jour revendiquent le pronostic avec la même force :
  // aucune raison objective d'en préférer une. Écrire un score au hasard
  // fausserait le taux de réussite en silence — le seul chiffre qui
  // justifierait un abonnement. On préfère ne pas noter et le signaler.
  if (exaequo.length > 1) {
    const detail = exaequo.map(c => `${c.fixture.home} vs ${c.fixture.away}`);
    console.warn(`   ⚠️  Appariement ambigu pour "${pronoMatch}" — ${exaequo.length} candidats : ${detail.join(' | ')}`);
    if (onAmbigu) onAmbigu({ pronostic: pronoMatch, candidats: detail, force: meilleur });
    return null;
  }

  return exaequo[0].fixture;
}

/**
 * Évalue si un pronostic est correct d'après le score réel.
 * Déterministe — aucun appel LLM.
 *
 * ⚠️ L'ordre des tests est critique. "Portugal -2.5" est un HANDICAP
 * (gagner par 3+ buts d'écart), pas un "Under 2.5 buts". L'ancienne
 * version testait l'Over/Under en premier et inversait donc tous les
 * handicaps — ce qui corrompait le taux de réussite à la source.
 *
 * @param {string} pronostic          ex. "Victoire Portugal", "Portugal -2.5", "Over 2.5"
 * @param {number} homeGoals
 * @param {number} awayGoals
 * @param {string} [homeName]         nom de l'équipe à domicile (si connu)
 * @param {string} [awayName]         nom de l'équipe à l'extérieur (si connu)
 * @returns {boolean|null}            null = cas non géré → fallback IA
 */
export function evalPronostic(pronostic, homeGoals, awayGoals, homeName = '', awayName = '') {
  // ── Vocabulaire fermé : la voie normale depuis la migration 011 ──
  // Si le libellé EST un code, on l'évalue par fonction pure. Aucune
  // interprétation, donc aucune des trois erreurs de notation qui ont
  // émaillé août (handicap, double chance, négation).
  if (codeValide(pronostic)) return evaluerCode(pronostic, homeGoals, awayGoals);

  const p = String(pronostic || '').toLowerCase().replace(',', '.');
  if (!p) return null;

  const diff  = homeGoals - awayGoals;
  const total = homeGoals + awayGoals;

  const nomDom  = normalizeTeam(homeName);
  const nomExt  = normalizeTeam(awayName);
  const pNorm   = normalizeTeam(p);
  const viseDom = Boolean(nomDom && pNorm.includes(nomDom));
  const viseExt = Boolean(nomExt && pNorm.includes(nomExt));

  // ── 1. HANDICAP — impérativement avant l'Over/Under ──────────
  // Reconnu si : le mot "handicap", ou un ±N accolé à un nom d'équipe.
  const mHcp = p.match(/([+-]\s*\d+(?:\.\d+)?)/);
  const estHandicap = mHcp && (/handicap|hcp/.test(p) || ((viseDom || viseExt) && !/(over|under|plus de|moins de|buts|goals|but)/.test(p)));
  if (estHandicap) {
    const h = parseFloat(mHcp[1].replace(/\s+/g, ''));
    // Handicap appliqué à l'équipe visée : son écart + handicap doit rester > 0
    return viseExt && !viseDom ? (-diff + h) > 0 : (diff + h) > 0;
  }

  // ── 2. OVER / UNDER (buts totaux) ────────────────────────────
  const mTot = p.match(/(over|under|plus de|moins de|\+|-)\s*(\d+(?:\.\d+)?)/);
  if (mTot && /(over|under|plus de|moins de|buts|goals)/.test(p)) {
    const seuil = parseFloat(mTot[2]);
    const estOver = /over|plus de|\+/.test(mTot[1]);
    return estOver ? total > seuil : total < seuil;
  }

  // ── 3. NÉGATION ──────────────────────────────────────────────
  // « Pas de match nul » était évalué comme « Match nul » : réponse
  // exactement inversée. Constaté le 12/08/2026 sur Palmeiras 1-1
  // Cerro Porteño — pari publié PERDU, enregistré GAGNÉ.
  const nie = /\b(pas de|pas d'|sans|aucun|aucune)\b/.test(p)
           || /\bnon\s*$/.test(p)
           || /\bne\b.*\bpas\b/.test(p);

  // ── 4. Double chance ─────────────────────────────────────────
  // Deux issues sur trois. DOIT passer avant le nul simple, sinon le
  // mot « nul » de « pas de nul » déclenche la mauvaise branche.
  const estDC = /double chance/.test(p) || /\b(1x|x2|12)\b/.test(p);
  if (estDC || (nie && /\bnul\b|\bdraw\b/.test(p))) {
    if (/\b1x\b/.test(p)) return diff >= 0;   // domicile ou nul
    if (/\bx2\b/.test(p)) return diff <= 0;   // nul ou extérieur
    if (/\b12\b/.test(p)) return diff !== 0;  // pas de nul
    if (nie && /\bnul\b|\bdraw\b/.test(p)) return diff !== 0;
    if (viseDom && !viseExt) return diff >= 0;
    if (viseExt && !viseDom) return diff <= 0;
    return null; // double chance non identifiable → arbitrage IA
  }

  // ── 5. Match nul simple ──────────────────────────────────────
  // "X" seul = nul, mais pas le "X" d'un pari combiné type "1/X"
  // (mi-temps/fin de match), qui doit partir en arbitrage IA.
  if (/\bnul\b|\bdraw\b/.test(p) || /^[xn]$/.test(p.trim())) {
    return nie ? diff !== 0 : diff === 0;
  }

  // ── 6. 1N2, y compris désigné par le nom de l'équipe ─────────
  const estVictoire = /victoire|win|gagne|vainqueur/.test(p);
  if (estVictoire && viseDom && !viseExt) return nie ? diff <= 0 : diff > 0;
  if (estVictoire && viseExt && !viseDom) return nie ? diff >= 0 : diff < 0;
  if (/victoire.*(dom|home|équipe a|team a|\b1\b)|home win/.test(p)) return diff > 0;
  if (/victoire.*(ext|away|équipe b|team b|\b2\b)|away win/.test(p)) return diff < 0;

  // ── 7. Les deux équipes marquent ─────────────────────────────
  if (/btts|les deux.*marquent|both.*score/.test(p)) {
    const lesDeux = homeGoals > 0 && awayGoals > 0;
    return nie ? !lesDeux : lesDeux;
  }

  return null; // cas non géré → fallback IA
}

/**
 * Un pronostic est « notable » si evalPronostic() sait le trancher.
 *
 * On sonde avec deux scores opposés : si la fonction renvoie null dans
 * les deux cas, le type de pari n'est pas supporté. Publier un tel pari
 * serait une impasse — on ne pourrait JAMAIS le compter gagné ou perdu,
 * et il diluerait le taux de réussite sans jamais le faire bouger.
 *
 * C'est l'invariant qui ferme la boucle génération ↔ notation.
 */
export function estNotable(ev) {
  // Depuis la migration 011, un code valide suffit : il est évaluable
  // par construction. C'est la voie normale.
  if (codeValide(ev?.pari_code)) return true;

  const p = ev?.pronostic_principal;
  if (!p || typeof p !== 'string' || p.trim().length < 3) return false;
  const a = evalPronostic(p, 3, 0, ev.equipe_a, ev.equipe_b);
  const b = evalPronostic(p, 0, 3, ev.equipe_a, ev.equipe_b);
  return a !== null || b !== null;
}

/**
 * Assure qu'un event porte un code de pari valide.
 * Si le modèle a renvoyé une phrase malgré la consigne, on tente la
 * traduction ; en cas d'échec le pari sera rejeté par le portillon.
 * Le libellé est TOUJOURS redérivé du code : une seule source de vérité.
 */
export function normaliserPari(ev) {
  let code = String(ev?.pari_code || '').trim().toUpperCase();
  if (!codeValide(code)) {
    code = codeDepuisTexte(ev?.pronostic_principal, ev?.equipe_a, ev?.equipe_b) || '';
  }
  if (!codeValide(code)) return { ...ev, pari_code: null };
  return {
    ...ev,
    pari_code: code,
    pronostic_principal: libelleCode(code, ev?.equipe_a || 'Domicile', ev?.equipe_b || 'Extérieur'),
  };
}

/**
 * Contrôle qu'un event est publiable. Retourne la liste des motifs de
 * rejet (vide = conforme). Empêche l'IA d'écrire n'importe quoi en base.
 *
 * @param {object} ev
 * @param {Set<string>} clesReelles  clés "domicile|exterieur" des matchs des sources
 */
export const PROBA_MIN = Number(process.env.VICTOR_PROBA_MIN || 0.65);

// Avantage minimum sur le juste prix du consensus pour publier (0 = toute
// cote au-dessus du juste prix). Les values de marché exigent 2 %.
export const SEUIL_VICTOR_MARCHE = Number(process.env.VICTOR_SEUIL_MARCHE || 0);

// « Moins de X buts » suspendus le 29/10 : 22 paris, 27 % gagnés pour 56 %
// prévus par les cotes (−53,6 %, z = −2,7), le seul écart net de l'analyse.
// VICTOR_MOINS_DE_BUTS=1 les réautorise.
export const MOINS_DE_BUTS_SUSPENDUS = process.env.VICTOR_MOINS_DE_BUTS !== '1';

/**
 * Le pari passe-t-il la règle du marché ? Pur.
 * @returns {{ok:true, cote, coteAffichee, bookmaker, probaJuste, coteJuste, valeur} | {ok:false, motif}}
 */
export function regleDuMarche(ev, cotesDuMatch, { seuil = SEUIL_VICTOR_MARCHE } = {}) {
  const code = ev?.pari_code;
  const pj = prixJuste(cotesDuMatch, code);
  if (!pj) return { ok: false, motif: 'pas de consensus du marché sur ce pari (moins de 5 bookmakers, ou marché incomplet)' };
  const m = cotesDuMatch?.meilleures?.[code];
  if (!m) return { ok: false, motif: `aucune cote de bookmaker pour "${code}"` };
  const nette = m.nette ?? coteNette(m.cote, m.bookmaker);
  const valeur = pj.probaJuste * nette - 1;
  if (!(valeur > seuil)) {
    return { ok: false, motif: `sous le juste prix du marché : meilleure cote ${nette.toFixed(2)} (${m.bookmaker}), juste prix ${pj.coteJuste.toFixed(2)}` };
  }
  return {
    ok: true, cote: Number(nette.toFixed(2)), coteAffichee: m.cote, bookmaker: m.bookmaker,
    probaJuste: pj.probaJuste, coteJuste: pj.coteJuste, valeur,
  };
}
/** Matchs envoyés à l'IA au plus : au-delà, la réponse est tronquée ou vide. */
export const MAX_MATCHS_IA = Number(process.env.VICTOR_MAX_MATCHS || 40);
// Tailles des messages allégés proposés à Groq quand il refuse le message complet.
export const MATCHS_GROQ = [12, 6];
export const EXIGER_COTE_MARCHE = process.env.VICTOR_EXIGER_COTE !== 'false';

/**
 * Le libellé de confiance découle de la probabilité, jamais de l'IA.
 * Le modèle écrivait les deux champs séparément : « Très élevée » pouvait
 * côtoyer une probabilité de 0,66. L'échelle publiée doit être celle que
 * l'audit mesure (victor/prompt.js : 5 ≥ 0,75 ; 4 de 0,65 à 0,75).
 */
export function confianceDepuisProba(p) {
  const x = Number(p);
  if (!Number.isFinite(x)) return null;
  if (x >= 0.75) return { confiance: 'Très élevée', confiance_score: 5 };
  if (x >= PROBA_MIN) return { confiance: 'Élevée', confiance_score: 4 };
  return null;
}

export function validerEvent(ev, clesReelles = null) {
  const motifs = [];

  if (!ev?.match || !ev.equipe_a || !ev.equipe_b) {
    motifs.push('équipes ou match manquants');
  }

  // Sans code valide, le pari n'est pas notable de façon fiable.
  // C'est la garantie qui remplace dix jours de correctifs par regex.
  if (!codeValide(ev?.pari_code)) {
    motifs.push(`pari sans code exploitable : "${(ev?.pronostic_principal || '').slice(0, 40)}"`);
  }

  // Refus explicite de parier : légitime de la part de Victor, mais ça
  // n'a rien à faire dans la table des pronostics.
  if (/^\s*(no bet|aucun pari|pas de pari|n\/a|aucun)\s*$/i.test(ev?.pronostic_principal || '')) {
    motifs.push('pas de pari proposé');
  } else if (!estNotable(ev)) {
    motifs.push(`pronostic non évaluable automatiquement : "${(ev?.pronostic_principal || '').slice(0, 40)}"`);
  }

  // ── Bande « Moyenne » retirée (audit du 02/10) ──
  // prompt.js promettait 55 à 65 % de réussite pour la confiance « Moyenne » ;
  // réalisé : 48 % sur 25 pronostics. Les bandes 4 et 5 tiennent leur
  // promesse. Sous PROBA_MIN, on ne publie plus. Réglable par variable
  // d'environnement si un audit futur montre que la bande est tenue.
  const proba = Number(ev?.probabilite);
  if ((Number.isFinite(proba) && proba < PROBA_MIN) || Number(ev?.confiance_score) === 3
      || /moyen|faible/i.test(String(ev?.confiance || ''))) {
    motifs.push(`confiance insuffisante (probabilité ${Number.isFinite(proba) ? proba : '?'} < ${PROBA_MIN})`);
  }
  // Suspendus le 29/10 (voir MOINS_DE_BUTS_SUSPENDUS).
  if (MOINS_DE_BUTS_SUSPENDUS && /^OU:UNDER:/.test(String(ev?.pari_code || ''))) {
    motifs.push('« moins de X buts » suspendus : 27 % de réussite pour 56 % prévus par les cotes (22 paris)');
  }


  // La cote doit rester dans le domaine du plausible
  const cote = Number(ev?.cote_estimee);
  if (ev?.cote_estimee != null && ev.cote_estimee !== '' && (!Number.isFinite(cote) || cote < 1.01 || cote > 51)) {
    motifs.push(`cote implausible : ${ev.cote_estimee}`);
  }

  // Le match doit exister dans les sources — ceinture et bretelles :
  // le prompt l'interdit déjà, mais on ne fait pas confiance à un LLM.
  if (clesReelles && ev?.equipe_a && ev?.equipe_b) {
    const a = normalizeTeam(ev.equipe_a), b = normalizeTeam(ev.equipe_b);
    if (!clesReelles.has(`${a}|${b}`) && !clesReelles.has(`${b}|${a}`)) {
      motifs.push('match absent des sources (inventé)');
    }
  }

  return motifs;
}

/**
 * Évalue si le value_bet est correct (même logique).
 */
export function evalValueBet(valueBet, homeGoals, awayGoals, homeName = '', awayName = '') {
  if (!valueBet || /^aucun$/i.test(String(valueBet).trim())) return null;
  return evalPronostic(valueBet, homeGoals, awayGoals, homeName, awayName);
}

// Fenêtre de rattrapage : le job tourne à 23h30 Paris, mais beaucoup de
// matchs finissent après (WNBA et MLB commencent vers 01h00 heure de Paris).
// En ne regardant que CURRENT_DATE, ces pronostics restaient NULL À VIE et
// disparaissaient silencieusement de l'échantillon — constaté le 04/08/2026 :
// 4 pronostics sur 5 jamais notés pour cette seule raison.
const CHECK_JOURS = Number(process.env.CHECK_RESULTS_JOURS || 3);
// ESPN (gratuit, sans quota) note en secours ce que les sources ci-dessus
// ne trouvent pas : divisions inférieures, Argentine, Chine… Du 03 au 14/10,
// 17 pronos sur 40 sont restés « en attente » faute de score. Sa fenêtre est
// plus longue : elle ne coûte aucun quota et rattrape les pronos anciens.
const CHECK_JOURS_ESPN = Math.max(CHECK_JOURS, Number(process.env.CHECK_RESULTS_JOURS_ESPN || 14));

/** Décale une date ISO de n jours. Midi UTC en pivot : aucun fuseau ne peut
 *  faire basculer le jour au passage. */
export function decalerJour(dateISO, n) {
  const d = new Date(`${dateISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function checkResults() {
  console.log(`\n🔎 Vérification des résultats (fenêtre ${CHECK_JOURS} jours)...\n`);

  const aujourdhui = new Date().toISOString().slice(0, 10);

  const { rows: pronostics } = await query(
    `SELECT id, to_char(date, 'YYYY-MM-DD') AS date_iso,
            match, sport, competition, equipe_a, equipe_b, pronostic_principal, value_bet, pari_code
     FROM ps_pronostics
     WHERE date >= CURRENT_DATE - $1::int
       AND resultat_reel IS NULL
     ORDER BY date DESC, id`,
    [CHECK_JOURS_ESPN]
  );
  // Au-delà de CHECK_JOURS, seul ESPN est interrogé : les autres sources
  // ont un quota, et elles ont déjà eu leur chance.
  const age = (p) => Math.round((new Date(aujourdhui) - new Date(p.date_iso)) / 864e5);
  const recent = (p) => age(p) <= CHECK_JOURS;
  const lireEspn = lecteurScoresEspn();

  if (pronostics.length === 0) {
    console.log('ℹ️  Aucun pronostic en attente de résultat.');
    return;
  }

  console.log(`📋 ${pronostics.length} pronostic(s) à vérifier...`);

  // ── Résultats par date ───────────────────────────────────────
  // On interroge chaque date concernée ET le lendemain : un match du
  // soir bascule au jour suivant selon le fuseau de la source (un match
  // à 23h00 Paris est daté du lendemain côté API américaine).
  const datesUtiles = new Set();
  for (const p of pronostics.filter(recent)) {
    datesUtiles.add(p.date_iso);
    const lendemain = decalerJour(p.date_iso, 1);
    if (lendemain <= aujourdhui) datesUtiles.add(lendemain);
  }

  const resultatsParDate = new Map();
  for (const d of [...datesUtiles].sort()) {
    resultatsParDate.set(d, await getResultsOfDay(d));
  }

  for (const p of pronostics) {
    try {
      let scoreReel = null, resultatReel = null, pronosticCorrect = null, valueBetCorrect = null;
      let source = 'ia';

      // ── Tentative sources factuelles ───────────
      // Sa propre date d'abord, puis le lendemain : en cas d'homonymie
      // entre deux journées, on privilégie la bonne.
      const candidats = [
        ...(resultatsParDate.get(p.date_iso) || []),
        ...(resultatsParDate.get(decalerJour(p.date_iso, 1)) || []),
      ];
      // L'ambiguïté est consignée : refuser de noter sans laisser de trace
      // reviendrait à perdre le pronostic en silence — il resterait « non
      // noté » sans que rien n'indique pourquoi (migration 013).
      let fixture = !recent(p) ? null : matchFixture(p.match, candidats, {
        onAmbigu: async ({ candidats: noms, force }) => {
          try {
            await query(
              `INSERT INTO ps_appariements_ambigus
                 (pronostic_id, match_annonce, candidats, force_match)
               VALUES ($1, $2, $3::jsonb, $4)
               ON CONFLICT (pronostic_id) DO NOTHING`,
              [p.id, p.match, JSON.stringify(noms), force]
            );
          } catch (e) {
            console.warn(`   ⚠️  File de revue inaccessible : ${e.message}`);
          }
        },
      });

      if (fixture) {
        // Guard : match pas encore terminé (getResultsOfDay ne renvoie
        // en principe que du FT, mais on ne fait pas confiance à l'amont)
        if (fixture.status !== 'FT') {
          console.log(`   ⏳ ${p.match} — Pas encore terminé (${fixture.status}), skip`);
          continue;
        }

        // Le score est lu dans le SENS DU PRONO : un code 1X2:AWAY désigne
        // son équipe B. Si la source a le match dans l'autre sens (le 15/10 :
        // prono « Juventus vs Celta Vigo », match réel Celta – Juventus),
        // lire ses buts tels quels notait le pari sur la mauvaise équipe.
        const inverse = estInverse(p.match, fixture);
        const hg = (inverse ? fixture.awayGoals : fixture.homeGoals) ?? 0;   // buts de l'équipe A du prono
        const ag = (inverse ? fixture.homeGoals : fixture.awayGoals) ?? 0;   // buts de l'équipe B
        const nomA = inverse ? fixture.away : fixture.home;
        const nomB = inverse ? fixture.home : fixture.away;
        scoreReel = `${hg}-${ag}`;
        resultatReel = `${fixture.home} ${fixture.homeGoals ?? 0}-${fixture.awayGoals ?? 0} ${fixture.away}`;
        // Le CODE fait foi. Le libellé n'est qu'un repli pour les
        // pronostics antérieurs à la migration 011.
        pronosticCorrect = codeValide(p.pari_code)
          ? evaluerCode(p.pari_code, hg, ag)
          : evalPronostic(p.pronostic_principal, hg, ag, nomA, nomB);
        valueBetCorrect  = evalValueBet(p.value_bet, hg, ag, nomA, nomB);
        source = fixture.source;
      }

      // ── Secours ESPN : même exigence (match terminé, les deux équipes
      // reconnues, un seul candidat), sans quota.
      if (!fixture) {
        // Dans le sens du prono d'abord, puis dans l'autre (même exigence
        // d'unicité) : le score est alors relu dans le sens du prono.
        let sc = await scoreEspnProno(p, lireEspn).catch(() => null);
        let inverse = false;
        if (!sc) {
          const envers = await scoreEspnProno({ ...p, equipe_a: p.equipe_b, equipe_b: p.equipe_a }, lireEspn).catch(() => null);
          if (envers) { sc = { butsDom: envers.butsExt, butsExt: envers.butsDom }; inverse = true; }
        }
        if (sc) {
          const hg = sc.butsDom, ag = sc.butsExt;   // buts des équipes A et B du prono
          fixture = { home: p.equipe_a, away: p.equipe_b, homeGoals: hg, awayGoals: ag, status: 'FT', source: 'espn' };
          scoreReel = `${hg}-${ag}`;
          resultatReel = inverse ? `${p.equipe_b} ${ag}-${hg} ${p.equipe_a}` : `${p.equipe_a} ${hg}-${ag} ${p.equipe_b}`;
          pronosticCorrect = codeValide(p.pari_code)
            ? evaluerCode(p.pari_code, hg, ag)
            : evalPronostic(p.pronostic_principal, hg, ag, p.equipe_a, p.equipe_b);
          valueBetCorrect = evalValueBet(p.value_bet, hg, ag, p.equipe_a, p.equipe_b);
          source = 'espn';
        }
      }

      // ── Match introuvable dans les sources : on NE DEMANDE PAS
      // le score à l'IA. Sans accès web elle l'inventerait, et c'est
      // exactement l'hallucination qu'on cherche à éliminer. On laisse
      // le pronostic en attente : il sera repris au prochain passage.
      if (!fixture) {
        // Au-delà de la fenêtre, le pronostic ne sera plus jamais repris :
        // on le signale explicitement plutôt que de le perdre en silence.
        if (age(p) >= CHECK_JOURS_ESPN) {
          console.warn(`   ⚠️  ${p.match} (${p.date_iso}) — introuvable après ${age(p)}j, DERNIER passage`);
        } else {
          console.log(`   ❔ ${p.match} (${p.date_iso}) — absent des sources, réessai demain`);
        }
        continue;
      }

      // ── Garde-fou : un non-pari ne se note pas ────────────────
      // Constaté le 04/08/2026 : un pronostic "NO BET" est passé par
      // l'arbitrage IA, qui l'a jugé GAGNANT — d'où un taux de réussite
      // de 100% sur un pari qui n'existait pas. On enregistre le score
      // (il est factuel et utile) mais on laisse pronostic_correct à NULL.
      const notable = estNotable({
        pronostic_principal: p.pronostic_principal,
        equipe_a: fixture.home, equipe_b: fixture.away,
      });
      if (!notable) {
        await query(
          `UPDATE ps_pronostics
           SET resultat_reel = $1, score_reel = $2,
               pronostic_correct = NULL, value_bet_correct = NULL, updated_at = NOW()
           WHERE id = $3`,
          [resultatReel, scoreReel, p.id]
        );
        console.log(`   ⊘ [${source}] ${p.match} — ${scoreReel} | non-pari, score enregistré sans notation`);
        continue;
      }

      // ── Score connu mais type de pari non géré par evalPronostic :
      // l'IA ne fait qu'ARBITRER un score déjà factuel. Aucun risque
      // d'invention — on lui interdit de fournir le score.
      if (pronosticCorrect === null) {
        console.log(`   🤖 Arbitrage IA pour "${p.match}" (${scoreReel})...`);
        const userMsg = `Score final RÉEL et vérifié : ${resultatReel}
(${fixture.home} a marqué ${fixture.homeGoals}, ${fixture.away} a marqué ${fixture.awayGoals})

Pronostic principal à juger : "${p.pronostic_principal}"
Value bet à juger : "${p.value_bet || 'aucun'}"

Le score ci-dessus est un fait établi : ne le remets pas en cause et n'en propose aucun autre.
Détermine uniquement si chaque pari est gagné. Réponds UNIQUEMENT avec ce JSON :
{ "pronostic_correct": true, "value_bet_correct": true, "commentaire": "" }
Utilise null si un pari est impossible à trancher.`;

        try {
          // noThinking : tâche de simple jugement, la réflexion interne
          // dévorait tout le budget de tokens sans rien apporter.
          const resp   = await callAI(
            'Tu arbitres des paris sportifs à partir d\'un score fourni. Réponds uniquement en JSON.',
            userMsg,
            600,
            { noThinking: true }
          );
          const result = extractJSON(resp);
          pronosticCorrect = result.pronostic_correct ?? null;
          valueBetCorrect  = result.value_bet_correct ?? valueBetCorrect;
          source = `${fixture.source}+ia`;
        } catch (iaErr) {
          console.warn(`   ⚠️  Arbitrage IA échoué pour "${p.match}": ${iaErr.message}`);
          // Le score reste factuel et exploitable : on l'enregistre quand même
        }
      }

      // ── Sauvegarde ────────────────────────────
      await query(
        `UPDATE ps_pronostics
         SET resultat_reel      = $1,
             score_reel         = $2,
             pronostic_correct  = $3,
             value_bet_correct  = $4,
             updated_at         = NOW()
         WHERE id = $5`,
        [resultatReel, scoreReel, pronosticCorrect ?? null, valueBetCorrect ?? null, p.id]
      );

      const emoji = pronosticCorrect === true ? '✅' : pronosticCorrect === false ? '❌' : '❓';
      console.log(`   ${emoji} [${source}] ${p.match} — ${scoreReel} | Pronostic: ${pronosticCorrect === true ? 'Correct' : pronosticCorrect === false ? 'Raté' : 'Inconnu'}`);

    } catch (err) {
      console.error(`   ❌ Erreur vérification "${p.match}":`, err.message);
    }
  }

  console.log('\n✅ Vérification terminée\n');
}

// ══════════════════════════════════════════════
// UPDATE VICTOR STATS — Calcul journalier
// ══════════════════════════════════════════════

/**
 * Recalcule les stats de toutes les dates ayant au moins un pronostic noté
 * dans la fenêtre de rattrapage.
 *
 * Indispensable depuis l'ajout de cette fenêtre : un match du soir noté
 * avec deux jours de retard appartient à SA date, pas à celle du jour où
 * on l'a enfin trouvé. Ne recalculer que CURRENT_DATE laisserait les
 * statistiques des jours précédents figées et fausses.
 */
export async function updateVictorStats({ jours = CHECK_JOURS_ESPN } = {}) {
  console.log('\n📊 Calcul des stats...\n');

  const { rows: dates } = await query(
    `SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS d
     FROM ps_pronostics
     WHERE date >= CURRENT_DATE - $1::int
       AND pronostic_correct IS NOT NULL
     ORDER BY 1`,
    [jours]
  );

  if (dates.length === 0) {
    console.log('ℹ️  Aucun résultat vérifié sur la fenêtre.');
    return;
  }

  for (const { d } of dates) {
    await calculerStatsPour(d);
  }
}

/** Calcule et sauvegarde les stats d'une date donnée. */
async function calculerStatsPour(dateISO) {
  try {
    const { rows } = await query(
      `SELECT
         COUNT(*)                                                              AS total,
         SUM(CASE WHEN pronostic_correct = true THEN 1 ELSE 0 END)            AS corrects,
         ROUND(100.0 * SUM(CASE WHEN pronostic_correct = true THEN 1 ELSE 0 END)
               / NULLIF(COUNT(*), 0), 2)                                      AS taux_global,
         -- ⚠️ Le libellé stocké est "Élevée"/"Très élevée"/"Moyenne" (accordé
         -- au féminin). L'ancien filtre cherchait "Élevé"/"Moyen" : il ne
         -- correspondait à AUCUNE ligne, donc ces deux taux valaient
         -- toujours 0% — y compris dans le message Telegram quotidien.
         ROUND(100.0 * SUM(CASE WHEN pronostic_correct = true AND confiance ILIKE '%élev%' THEN 1 ELSE 0 END)
               / NULLIF(SUM(CASE WHEN confiance ILIKE '%élev%' THEN 1 ELSE 0 END), 0), 2) AS taux_eleve,
         ROUND(100.0 * SUM(CASE WHEN pronostic_correct = true AND confiance ILIKE 'moyen%' THEN 1 ELSE 0 END)
               / NULLIF(SUM(CASE WHEN confiance ILIKE 'moyen%' THEN 1 ELSE 0 END), 0), 2) AS taux_moyen,
         ROUND(100.0 * SUM(CASE WHEN value_bet_correct = true THEN 1 ELSE 0 END)
               / NULLIF(SUM(CASE WHEN value_bet IS NOT NULL THEN 1 ELSE 0 END), 0), 2) AS taux_value,
         -- ROI simulé, mise fixe 10€.
         -- Calculé UNIQUEMENT sur les paris dont la cote est connue : sans
         -- cote, un pari gagnant produisait NULL et disparaissait du SUM,
         -- ce qui sous-estimait le ROI en ne gardant que les pertes.
         --
         -- Et UNIQUEMENT sur les cotes confirmées par le marché (02/10). Une
         -- cote écrite par l'IA n'est pas un prix : sur 64 paris, ceux-là
         -- passaient à 80 % contre 56 % pour les cotes réelles, et gonflaient
         -- ce chiffre publié chaque soir. Les doubles chances « confirmées »
         -- sont exclues aussi : leur cote était celle du nul (bug corrigé).
         ROUND(SUM(CASE
           WHEN cote_estimee IS NULL OR cote_confirmee IS NOT TRUE
                OR pari_code LIKE 'DC:%'       THEN 0
           WHEN pronostic_correct = true      THEN (cote_estimee - 1) * 10
           ELSE -10
         END), 2) AS roi,
         SUM(CASE WHEN cote_estimee IS NOT NULL AND cote_confirmee IS TRUE
                   AND pari_code NOT LIKE 'DC:%' THEN 1 ELSE 0 END) AS roi_base
       FROM ps_pronostics
       WHERE date = $1
         AND pronostic_correct IS NOT NULL`,
      [dateISO]
    );

    const s = rows[0];
    if (!s || parseInt(s.total) === 0) {
      console.log('ℹ️  Aucun résultat vérifié pour aujourd\'hui.');
      return;
    }

    await query(
      `INSERT INTO ps_victor_stats
         (date, taux_global, taux_confiance_eleve, taux_confiance_moyen,
          taux_value_bet, roi_mise_fixe, total_pronostics, pronostics_corrects)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (date) DO UPDATE SET
         taux_global           = EXCLUDED.taux_global,
         taux_confiance_eleve  = EXCLUDED.taux_confiance_eleve,
         taux_confiance_moyen  = EXCLUDED.taux_confiance_moyen,
         taux_value_bet        = EXCLUDED.taux_value_bet,
         roi_mise_fixe         = EXCLUDED.roi_mise_fixe,
         total_pronostics      = EXCLUDED.total_pronostics,
         pronostics_corrects   = EXCLUDED.pronostics_corrects`,
      [
        dateISO,
        s.taux_global  || 0,
        s.taux_eleve   || 0,
        s.taux_moyen   || 0,
        s.taux_value   || 0,
        s.roi          || 0,
        parseInt(s.total),
        parseInt(s.corrects),
      ]
    );

    console.log(`   📅 Date: ${dateISO}`);
    console.log(`   🎯 Taux global: ${s.taux_global}% (${s.corrects}/${s.total})`);
    console.log(`   🔥 Confiance Élevée: ${s.taux_eleve ?? 'N/A'}%`);
    console.log(`   📊 Confiance Moyenne: ${s.taux_moyen ?? 'N/A'}%`);
    console.log(`   💰 Value Bet: ${s.taux_value ?? 'N/A'}%`);
    console.log(`   📈 ROI simulé: ${s.roi > 0 ? '+' : ''}${s.roi}€ sur ${s.roi_base}/${s.total} pari(s) cotés`);
    console.log('\n✅ Stats sauvegardées\n');

  } catch (err) {
    console.error('❌ Erreur calcul stats:', err.message);
    throw err;
  }
}

// ══════════════════════════════════════════════
// WEEKLY VICTOR REVIEW — Bilan hebdomadaire
// ══════════════════════════════════════════════

/**
 * Analyse les performances de la semaine et génère
 * de nouvelles règles pour Victor via Claude.
 * Insère le résultat dans ps_victor_rules.
 */
export async function weeklyVictorReview() {
  console.log('\n📊 Weekly Victor Review — démarrage...\n');

  if (!GEMINI_API_KEY) {
    console.warn('⚠️  GEMINI_API_KEY manquante — review impossible');
    return;
  }

  // ── Numéro de semaine ISO ─────────────────────
  const now = new Date();
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const weekNum = Math.ceil(((now - startOfYear) / 86400000 + startOfYear.getDay() + 1) / 7);
  const semaine = `${now.getFullYear()}-W${String(weekNum).padStart(2, '0')}`;

  // ── Stats des 7 derniers jours ────────────────
  let statsHebdo;
  try {
    const { rows } = await query(`
      SELECT date, taux_global, taux_confiance_eleve,
             taux_value_bet, roi_mise_fixe,
             total_pronostics, pronostics_corrects
      FROM ps_victor_stats
      WHERE date >= NOW() - INTERVAL '7 days'
      ORDER BY date DESC
    `);
    statsHebdo = rows;
  } catch (err) {
    console.error('❌ [Review] Erreur récupération stats:', err.message);
    return;
  }

  const totalPronostics = statsHebdo.reduce((s, r) => s + (parseInt(r.total_pronostics) || 0), 0);
  if (totalPronostics < 10) {
    console.log(`ℹ️  Pas assez de données cette semaine (${totalPronostics}/10 minimum) — review reportée`);
    return;
  }

  // ── 10 dernières erreurs ──────────────────────
  let erreurs;
  try {
    const { rows } = await query(`
      SELECT sport, competition, match,
             pronostic_principal, confiance,
             resultat_reel, score_reel, date
      FROM ps_pronostics
      WHERE pronostic_correct = false
        AND date >= NOW() - INTERVAL '7 days'
      ORDER BY date DESC
      LIMIT 10
    `);
    erreurs = rows;
  } catch (err) {
    console.error('❌ [Review] Erreur récupération erreurs:', err.message);
    erreurs = [];
  }

  // ── Appel Gemma (Google AI) ───────────────────
  console.log(`🤖 Analyse des performances par Gemma (${GEMMA_MODEL})...`);

  const prompt = `Tu es l'analyste de Victor, un pronostiqueur sportif IA.
Analyse ces performances de la semaine ${semaine} et génère des directives opérationnelles.

STATS DE LA SEMAINE :
${JSON.stringify(statsHebdo, null, 2)}

ERREURS DE LA SEMAINE :
${JSON.stringify(erreurs, null, 2)}

Identifie :
1. Les 3 biais principaux de Victor (patterns d'erreur récurrents)
2. Les 5 nouvelles règles à appliquer la semaine prochaine
3. Les sports à aborder avec prudence (et pourquoi)
4. Les types de paris sous-performants à éviter

Réponds UNIQUEMENT avec ce JSON :
{
  "biais": ["biais 1", "biais 2", "biais 3"],
  "regles": [
    "Règle 1 : ...",
    "Règle 2 : ...",
    "Règle 3 : ...",
    "Règle 4 : ...",
    "Règle 5 : ..."
  ],
  "sports_prudence": {
    "sport": "raison"
  },
  "paris_eviter": ["type de pari 1", "type de pari 2"]
}`;

  let reviewData;
  try {
    const resp = await callAI(
      'Tu analyses des données sportives. Réponds uniquement en JSON valide, sans texte hors JSON.',
      prompt,
      2000
    );
    reviewData = extractJSON(resp);
  } catch (err) {
    console.error('❌ [Review] Tous les moteurs IA ont échoué:', err.message);
    return;
  }

  // ── Sauvegarde dans ps_victor_rules ───────────
  try {
    await query(
      `INSERT INTO ps_victor_rules (semaine, regles, biais, sports_prudence)
       VALUES ($1, $2, $3, $4)`,
      [
        semaine,
        JSON.stringify(reviewData.regles || []),
        JSON.stringify(reviewData.biais || []),
        JSON.stringify(reviewData.sports_prudence || {}),
      ]
    );

    const nbRegles = (reviewData.regles || []).length;
    console.log(`✅ ${nbRegles} nouvelles règles générées pour la semaine ${semaine}`);

    if (reviewData.biais?.length) {
      console.log(`   Biais détectés :`);
      reviewData.biais.forEach(b => console.log(`     • ${b}`));
    }
    if (Object.keys(reviewData.sports_prudence || {}).length) {
      console.log(`   Sports prudence : ${Object.keys(reviewData.sports_prudence).join(', ')}`);
    }

  } catch (err) {
    console.error('❌ [Review] Erreur sauvegarde règles:', err.message);
  }
}
