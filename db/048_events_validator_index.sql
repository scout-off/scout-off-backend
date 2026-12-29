-- Migration 048: no-op on SQLite.
-- The index is created by migration 047; PostgreSQL builds it separately so it
-- can use CREATE INDEX CONCURRENTLY.

SELECT 1;
