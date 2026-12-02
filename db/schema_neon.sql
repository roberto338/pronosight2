-- 28 tables en prod

CREATE TABLE IF NOT EXISTS nexus_bankroll (
  id               SERIAL,
  balance          NUMERIC NOT NULL,
  initial_balance  NUMERIC NOT NULL,
  currency         VARCHAR(3) NOT NULL DEFAULT 'EUR',
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);


CREATE TABLE IF NOT EXISTS nexus_bets (
  id               SERIAL,
  match_name       TEXT NOT NULL,
  market           TEXT NOT NULL,
  odds             NUMERIC NOT NULL,
  stake            NUMERIC NOT NULL,
  confidence       NUMERIC,
  agent            VARCHAR(32) DEFAULT 'radar',
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  profit           NUMERIC,
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_nexus_bets_created_at ON public.nexus_bets USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nexus_bets_status ON public.nexus_bets USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_content (
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  project          VARCHAR(100) NOT NULL,
  format           VARCHAR(50) NOT NULL,
  topic            VARCHAR(200),
  content          TEXT,
  platform         VARCHAR(50),
  scheduled_at     TIMESTAMPTZ,
  published_at     TIMESTAMPTZ,
  buffer_post_id   VARCHAR(100),
  status           VARCHAR(20) NOT NULL DEFAULT 'draft',
  engagement       JSONB DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_content_project ON public.nexus_content USING btree (project);
CREATE INDEX IF NOT EXISTS idx_content_scheduled ON public.nexus_content USING btree (scheduled_at);
CREATE INDEX IF NOT EXISTS idx_content_status ON public.nexus_content USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_decisions (
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  type             VARCHAR(50) NOT NULL,
  title            VARCHAR(200) NOT NULL,
  description      TEXT NOT NULL,
  analysis         JSONB DEFAULT '{}',
  action_plan      JSONB DEFAULT '[]',
  status           VARCHAR(20) NOT NULL DEFAULT 'pending',
  score            INTEGER DEFAULT 0,
  telegram_msg_id  BIGINT,
  decided_at       TIMESTAMPTZ,
  executed_at      TIMESTAMPTZ,
  result           JSONB DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_decisions_created ON public.nexus_decisions USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_score ON public.nexus_decisions USING btree (score DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON public.nexus_decisions USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_goals (
  id               SERIAL,
  title            VARCHAR(200) NOT NULL,
  description      TEXT,
  deadline         DATE,
  status           VARCHAR(20) NOT NULL DEFAULT 'active',
  progress         INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_goals_deadline ON public.nexus_goals USING btree (deadline);
CREATE INDEX IF NOT EXISTS idx_nexus_goals_status ON public.nexus_goals USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_ltm (
  id               SERIAL,
  category         VARCHAR(50) NOT NULL,
  key              VARCHAR(200) NOT NULL,
  value            TEXT NOT NULL,
  confidence       DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  source_task_id   INTEGER,
  times_confirmed  INTEGER NOT NULL DEFAULT 1,
  last_seen        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_ltm_category ON public.nexus_ltm USING btree (category);
CREATE INDEX IF NOT EXISTS idx_nexus_ltm_ranking ON public.nexus_ltm USING btree (confidence DESC, times_confirmed DESC, last_seen DESC);

CREATE TABLE IF NOT EXISTS nexus_ltm_log (
  id               SERIAL,
  memory_id        INTEGER NOT NULL,
  action           VARCHAR(20) NOT NULL,
  old_value        TEXT,
  new_value        TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_ltm_log_memory ON public.nexus_ltm_log USING btree (memory_id);
CREATE INDEX IF NOT EXISTS idx_nexus_ltm_log_ts ON public.nexus_ltm_log USING btree (created_at DESC);

CREATE TABLE IF NOT EXISTS nexus_memory (
  id               SERIAL,
  chat_id          VARCHAR(32) NOT NULL,
  role             VARCHAR(16) NOT NULL,
  content          TEXT NOT NULL,
  agent_type       VARCHAR(32),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_memory_chat_created ON public.nexus_memory USING btree (chat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS nexus_outputs (
  id               SERIAL,
  task_id          INTEGER NOT NULL,
  output           TEXT NOT NULL,
  meta             JSONB NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_outputs_task_id ON public.nexus_outputs USING btree (task_id);

CREATE TABLE IF NOT EXISTS nexus_outreach (
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  campaign         VARCHAR(100),
  email            VARCHAR(200),
  name             VARCHAR(100),
  context          TEXT,
  status           VARCHAR(20) NOT NULL DEFAULT 'queued',
  brevo_msg_id     VARCHAR(100),
  sent_at          TIMESTAMPTZ,
  follow_up_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_outreach_campaign ON public.nexus_outreach USING btree (campaign);
CREATE INDEX IF NOT EXISTS idx_outreach_followup ON public.nexus_outreach USING btree (follow_up_at);
CREATE INDEX IF NOT EXISTS idx_outreach_status ON public.nexus_outreach USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_revenue (
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  project          VARCHAR(100) NOT NULL,
  amount           NUMERIC NOT NULL,
  currency         VARCHAR(3) NOT NULL DEFAULT 'EUR',
  source           VARCHAR(50),
  stripe_charge_id VARCHAR(100),
  stripe_customer  VARCHAR(100),
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_revenue_project ON public.nexus_revenue USING btree (project);
CREATE INDEX IF NOT EXISTS idx_revenue_recorded ON public.nexus_revenue USING btree (recorded_at DESC);

CREATE TABLE IF NOT EXISTS nexus_routines (
  id               SERIAL,
  name             VARCHAR(100) NOT NULL,
  cron_expression  VARCHAR(50) NOT NULL,
  task_type        VARCHAR(50) NOT NULL,
  payload          JSONB NOT NULL DEFAULT '{}',
  active           BOOLEAN NOT NULL DEFAULT true,
  last_run         TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nexus_routines_active ON public.nexus_routines USING btree (active);

CREATE TABLE IF NOT EXISTS nexus_saas (
  id               UUID NOT NULL DEFAULT gen_random_uuid(),
  name             VARCHAR(100) NOT NULL,
  concept          TEXT,
  spec             JSONB DEFAULT '{}',
  deploy_url       VARCHAR(300),
  landing_url      VARCHAR(300),
  stripe_link      VARCHAR(300),
  github_repo      VARCHAR(300),
  render_svc_id    VARCHAR(100),
  brevo_list_id    INTEGER,
  status           VARCHAR(30) NOT NULL DEFAULT 'building',
  mrr              NUMERIC NOT NULL DEFAULT 0,
  decision_id      UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_saas_decision ON public.nexus_saas USING btree (decision_id);
CREATE INDEX IF NOT EXISTS idx_saas_status ON public.nexus_saas USING btree (status);

CREATE TABLE IF NOT EXISTS nexus_tasks (
  id               SERIAL,
  agent_type       VARCHAR(32) NOT NULL,
  input            TEXT NOT NULL,
  meta             JSONB NOT NULL DEFAULT '{}',
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  error            TEXT,
  scheduled_for    TIMESTAMPTZ,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3
);

CREATE INDEX IF NOT EXISTS idx_nexus_tasks_agent_type ON public.nexus_tasks USING btree (agent_type);
CREATE INDEX IF NOT EXISTS idx_nexus_tasks_claim ON public.nexus_tasks USING btree (status, created_at);
CREATE INDEX IF NOT EXISTS idx_nexus_tasks_created_at ON public.nexus_tasks USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nexus_tasks_status ON public.nexus_tasks USING btree (status);

CREATE TABLE IF NOT EXISTS pa_analyses (
  id               SERIAL,
  equipe_dom       VARCHAR(100) NOT NULL,
  equipe_ext       VARCHAR(100) NOT NULL,
  competition      VARCHAR(100),
  coup_envoi       TIMESTAMPTZ,
  model_version    VARCHAR(20) NOT NULL,
  lambda_dom       NUMERIC NOT NULL,
  lambda_ext       NUMERIC NOT NULL,
  rho              NUMERIC NOT NULL,
  att_dom          NUMERIC,
  def_dom          NUMERIC,
  att_ext          NUMERIC,
  def_ext          NUMERIC,
  n_matchs_dom     SMALLINT,
  n_matchs_ext     SMALLINT,
  score_confiance  SMALLINT,
  iterations       INTEGER,
  calcule_le       TIMESTAMPTZ NOT NULL DEFAULT now(),
  buts_dom_reels   SMALLINT,
  buts_ext_reels   SMALLINT,
  verifie_le       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pa_analyses_a_verifier ON public.pa_analyses USING btree (coup_envoi) WHERE (verifie_le IS NULL);
CREATE INDEX IF NOT EXISTS idx_pa_analyses_coup_envoi ON public.pa_analyses USING btree (coup_envoi DESC);
CREATE INDEX IF NOT EXISTS idx_pa_analyses_version ON public.pa_analyses USING btree (model_version, calcule_le DESC);

CREATE TABLE IF NOT EXISTS pa_analysis_markets (
  id               SERIAL,
  analyse_id       INTEGER NOT NULL,
  marche           VARCHAR(20) NOT NULL,
  selection        VARCHAR(20) NOT NULL,
  proba            NUMERIC NOT NULL,
  proba_basse      NUMERIC,
  proba_haute      NUMERIC,
  cote_juste       NUMERIC,
  cote_offerte     NUMERIC,
  bookmaker        VARCHAR(40),
  edge             NUMERIC,
  est_value        BOOLEAN NOT NULL DEFAULT false,
  gagnant          BOOLEAN
);

CREATE INDEX IF NOT EXISTS idx_pa_markets_calibration ON public.pa_analysis_markets USING btree (marche, proba) WHERE (gagnant IS NOT NULL);
CREATE UNIQUE INDEX idx_pa_markets_unique ON public.pa_analysis_markets USING btree (analyse_id, marche, selection);
CREATE INDEX IF NOT EXISTS idx_pa_markets_value ON public.pa_analysis_markets USING btree (est_value, edge DESC) WHERE (est_value = true);

CREATE TABLE IF NOT EXISTS pa_match_results (
  id               SERIAL,
  source           VARCHAR(30) NOT NULL,
  source_match_id  VARCHAR(40),
  competition      VARCHAR(100),
  competition_code VARCHAR(10),
  joue_le          DATE NOT NULL,
  equipe_dom_id    VARCHAR(40) NOT NULL,
  equipe_ext_id    VARCHAR(40) NOT NULL,
  equipe_dom       VARCHAR(100) NOT NULL,
  equipe_ext       VARCHAR(100) NOT NULL,
  buts_dom         SMALLINT NOT NULL,
  buts_ext         SMALLINT NOT NULL,
  collecte_le      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pa_results_dom ON public.pa_match_results USING btree (equipe_dom_id, joue_le DESC);
CREATE INDEX IF NOT EXISTS idx_pa_results_ext ON public.pa_match_results USING btree (equipe_ext_id, joue_le DESC);
CREATE UNIQUE INDEX idx_pa_results_rencontre ON public.pa_match_results USING btree (joue_le, equipe_dom_id, equipe_ext_id);
CREATE UNIQUE INDEX idx_pa_results_source ON public.pa_match_results USING btree (source, source_match_id) WHERE (source_match_id IS NOT NULL);

CREATE TABLE IF NOT EXISTS presales (
  id               SERIAL,
  email            VARCHAR(255) NOT NULL,
  name             VARCHAR(255) NOT NULL,
  plan             VARCHAR(50),
  created_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  paid             BOOLEAN DEFAULT false,
  stripe_customer_id VARCHAR(255),
  stripe_subscription_id VARCHAR(255),
  paid_at          TIMESTAMP WITHOUT TIME ZONE
);


CREATE TABLE IF NOT EXISTS ps_appariements_ambigus (
  id               SERIAL,
  pronostic_id     INTEGER NOT NULL,
  match_annonce    TEXT NOT NULL,
  candidats        JSONB NOT NULL,
  force_match      SMALLINT,
  resolu           BOOLEAN NOT NULL DEFAULT false,
  detecte_le       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolu_le        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ambigus_a_traiter ON public.ps_appariements_ambigus USING btree (detecte_le) WHERE (resolu = false);
CREATE UNIQUE INDEX idx_ambigus_pronostic ON public.ps_appariements_ambigus USING btree (pronostic_id);

CREATE TABLE IF NOT EXISTS ps_pronostics (
  id               SERIAL,
  date             DATE NOT NULL,
  sport            VARCHAR(50),
  competition      VARCHAR(100),
  match            VARCHAR(200),
  equipe_a         VARCHAR(100),
  equipe_b         VARCHAR(100),
  heure            VARCHAR(10),
  enjeu            TEXT,
  contexte         TEXT,
  forme_equipe_a   TEXT,
  forme_equipe_b   TEXT,
  infirmerie       TEXT,
  stats_cles       JSONB,
  analyse_tactique TEXT,
  pronostic_principal VARCHAR(200),
  cote_estimee     NUMERIC,
  confiance        VARCHAR(20),
  value_bet        VARCHAR(200),
  cote_value       NUMERIC,
  pari_a_eviter    TEXT,
  score_predit     VARCHAR(50),
  confiance_score  INTEGER,
  analyse_courte   TEXT,
  phrase_signature TEXT,
  resultat_reel    VARCHAR(100),
  score_reel       VARCHAR(50),
  pronostic_correct BOOLEAN,
  value_bet_correct BOOLEAN,
  patterns_appliques JSONB,
  created_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  updated_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  pari_code        VARCHAR(40),
  cote_confirmee   BOOLEAN,
  moteur           VARCHAR(24),
  modele           VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_pronostics_moteur ON public.ps_pronostics USING btree (moteur, date) WHERE (moteur IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ps_pronostics_confiance ON public.ps_pronostics USING btree (confiance);
CREATE INDEX IF NOT EXISTS idx_ps_pronostics_cote_confirmee ON public.ps_pronostics USING btree (cote_confirmee, date) WHERE (cote_confirmee IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ps_pronostics_date ON public.ps_pronostics USING btree (date DESC);
CREATE INDEX IF NOT EXISTS idx_ps_pronostics_sans_code ON public.ps_pronostics USING btree (date) WHERE (pari_code IS NULL);
CREATE INDEX IF NOT EXISTS idx_ps_pronostics_sport ON public.ps_pronostics USING btree (sport);
CREATE UNIQUE INDEX idx_ps_pronostics_unique_jour ON public.ps_pronostics USING btree (date, lower(regexp_replace((match)::text, '\s+'::text, ' '::text, 'g'::text)));

CREATE TABLE IF NOT EXISTS ps_pronostics_marche (
  prono_id         INTEGER NOT NULL,
  date             DATE NOT NULL,
  proba_juste      NUMERIC,
  cote_juste       NUMERIC,
  valeur           NUMERIC,
  cote_affichee    NUMERIC,
  bookmaker        VARCHAR(80),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pronostics_marche_date ON public.ps_pronostics_marche USING btree (date DESC);

CREATE TABLE IF NOT EXISTS ps_valeurs_marche (
  id               SERIAL,
  date             DATE NOT NULL,
  match            VARCHAR(200) NOT NULL,
  competition      VARCHAR(100),
  equipe_a         VARCHAR(100) NOT NULL,
  equipe_b         VARCHAR(100) NOT NULL,
  debut_utc        TIMESTAMPTZ,
  sport_key        VARCHAR(80),
  code_compet      VARCHAR(10),
  pari_code        VARCHAR(40) NOT NULL,
  libelle          VARCHAR(200),
  cote             NUMERIC NOT NULL,
  bookmaker        VARCHAR(80),
  proba_juste      NUMERIC NOT NULL,
  avantage         NUMERIC NOT NULL,
  nb_bookmakers    INTEGER,
  score_reel       VARCHAR(20),
  gagne            BOOLEAN,
  note_le          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_valeurs_marche_a_noter ON public.ps_valeurs_marche USING btree (date) WHERE (gagne IS NULL);
CREATE INDEX IF NOT EXISTS idx_valeurs_marche_date ON public.ps_valeurs_marche USING btree (date DESC);
CREATE UNIQUE INDEX uq_valeurs_marche ON public.ps_valeurs_marche USING btree (date, match, pari_code);

CREATE TABLE IF NOT EXISTS ps_valeurs_sharp (
  valeur_id        INTEGER NOT NULL,
  date             DATE NOT NULL,
  proba_sharp      NUMERIC NOT NULL,
  source           VARCHAR(40),
  avantage_sharp   NUMERIC,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_valeurs_sharp_date ON public.ps_valeurs_sharp USING btree (date DESC);

CREATE TABLE IF NOT EXISTS ps_victor_patterns (
  id               SERIAL,
  nom              VARCHAR(200) NOT NULL,
  type             VARCHAR(50),
  sport            VARCHAR(50),
  equipe_a         VARCHAR(100),
  equipe_b         VARCHAR(100),
  condition_trigger TEXT,
  pattern_observe  TEXT,
  occurrences_total INTEGER DEFAULT 0,
  occurrences_confirmees INTEGER DEFAULT 0,
  taux_confirmation NUMERIC DEFAULT 0,
  pari_suggere     VARCHAR(100),
  fiabilite        VARCHAR(20),
  derniere_confirmation DATE,
  actif            BOOLEAN DEFAULT true,
  created_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ps_patterns_actif ON public.ps_victor_patterns USING btree (actif);
CREATE INDEX IF NOT EXISTS idx_ps_patterns_fiabilite ON public.ps_victor_patterns USING btree (fiabilite);
CREATE INDEX IF NOT EXISTS idx_ps_patterns_sport ON public.ps_victor_patterns USING btree (sport);

CREATE TABLE IF NOT EXISTS ps_victor_rules (
  id               SERIAL,
  semaine          VARCHAR(20),
  regles           JSONB,
  biais            JSONB,
  sports_prudence  JSONB,
  created_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);


CREATE TABLE IF NOT EXISTS ps_victor_stats (
  id               SERIAL,
  date             DATE NOT NULL,
  taux_global      NUMERIC,
  taux_confiance_eleve NUMERIC,
  taux_confiance_moyen NUMERIC,
  taux_value_bet   NUMERIC,
  roi_mise_fixe    NUMERIC,
  total_pronostics INTEGER DEFAULT 0,
  pronostics_corrects INTEGER DEFAULT 0,
  created_at       TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ps_stats_date ON public.ps_victor_stats USING btree (date DESC);

CREATE TABLE IF NOT EXISTS usage_log (
  id               BIGSERIAL,
  jour             DATE NOT NULL DEFAULT CURRENT_DATE,
  service          VARCHAR(32) NOT NULL,
  endpoint         VARCHAR(120),
  unites           INTEGER NOT NULL DEFAULT 1,
  tokens_entree    INTEGER,
  tokens_sortie    INTEGER,
  succes           BOOLEAN NOT NULL DEFAULT true,
  contexte         VARCHAR(64),
  cree_le          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_usage_jour_service ON public.usage_log USING btree (jour, service);
CREATE INDEX IF NOT EXISTS idx_usage_purge ON public.usage_log USING btree (cree_le);

CREATE TABLE IF NOT EXISTS victor_jobs (
  id               SERIAL,
  name             VARCHAR(32) NOT NULL,
  data             JSONB NOT NULL DEFAULT '{}',
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  priority         INTEGER NOT NULL DEFAULT 5,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  progress         INTEGER NOT NULL DEFAULT 0,
  error            TEXT,
  result           JSONB,
  dedupe_key       VARCHAR(64),
  scheduled_for    TIMESTAMPTZ,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_victor_jobs_claim ON public.victor_jobs USING btree (status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_victor_jobs_created ON public.victor_jobs USING btree (created_at DESC);

