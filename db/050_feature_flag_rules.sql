-- Migration 050: feature-flag targeting rules
-- JSON array of ordered rules (allowWallets / roles / percentage); NULL = none.

ALTER TABLE feature_flags ADD COLUMN rules TEXT;
