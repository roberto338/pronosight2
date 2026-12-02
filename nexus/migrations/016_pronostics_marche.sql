-- ══════════════════════════════════════════════
-- 016 — Le prix du marché de chaque prono de Victor
-- ══════════════════════════════════════════════
--
-- Strictement additive : une table nouvelle, aucune table existante touchée
-- (l'exécuteur run_migration.js refuse tout ALTER TABLE ; ps_pronostics
-- reste donc tel quel, et ce prix vit à côté, une ligne par prono).
--
-- Pourquoi (02/12) : au moment de publier, Victor calcule le juste prix du
-- consensus des bookmakers (marge retirée) et la marge de la cote touchée sur
-- ce juste prix (victor/core.js, regleDuMarche). Ces chiffres étaient perdus
-- après l'envoi Telegram. Sans eux :
--   • impossible de mesurer quel écart minimum exiger avant de publier ;
--   • l'app ne peut pas montrer la « chance selon le marché », le seul
--     chiffre de probabilité mesuré comme fiable (l'avis de l'IA ne l'est pas).
--
-- Pas de clé étrangère : ps_pronostics n'a ni clé primaire ni contrainte
-- d'unicité sur id (seul un index unique sur date + match).

CREATE TABLE IF NOT EXISTS ps_pronostics_marche (
  prono_id       INTEGER      PRIMARY KEY,   -- ps_pronostics.id
  date           DATE         NOT NULL,      -- celle du prono (lecture par période sans jointure)
  proba_juste    NUMERIC(6,5),               -- chance selon le marché, marge retirée (méthode de la puissance)
  cote_juste     NUMERIC(7,3),               -- 1 / proba_juste : à jouer au-dessus
  valeur         NUMERIC(7,4),               -- cote touchée × proba_juste − 1 : la marge sur le juste prix
  cote_affichee  NUMERIC(7,3),               -- meilleure cote vue chez le bookmaker
  bookmaker      VARCHAR(80),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pronostics_marche_date ON ps_pronostics_marche (date DESC);
