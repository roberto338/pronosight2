-- ══════════════════════════════════════════════
-- 017 — Le juste prix du marché le plus précis, pour chaque value
-- ══════════════════════════════════════════════
--
-- Strictement additive : une table nouvelle, aucune table existante touchée.
--
-- Pourquoi (02/12, scripts/ecart-valeurs.js) : nos values dont la meilleure
-- cote venait d'une bourse de paris ont fait −4,9 % face à la clôture, celles
-- des bookmakers classiques +3,0 %. Quand le marché le plus précis (Pinnacle,
-- bourses) contredit la moyenne des bookmakers, c'est lui qui a raison.
-- Hypothèse à mesurer AVANT d'en faire un filtre : une value n'est bonne que
-- si sa cote dépasse aussi le juste prix de ce marché. On enregistre donc,
-- pour chaque value diffusée, ce juste prix (« sharp ») à la publication.
--
-- Pas de clé étrangère, comme ps_pronostics_marche (016) : une table à côté,
-- qu'on peut vider ou supprimer sans jamais toucher aux values.

CREATE TABLE IF NOT EXISTS ps_valeurs_sharp (
  valeur_id       INTEGER      PRIMARY KEY,   -- ps_valeurs_marche.id
  date            DATE         NOT NULL,
  proba_sharp     NUMERIC(6,5) NOT NULL,      -- juste prix du bookmaker le plus précis, marge retirée (puissance)
  source          VARCHAR(40),                -- Pinnacle, sinon Betfair, Matchbook, Smarkets
  avantage_sharp  NUMERIC(7,4),               -- cote nette × proba_sharp − 1
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_valeurs_sharp_date ON ps_valeurs_sharp (date DESC);
