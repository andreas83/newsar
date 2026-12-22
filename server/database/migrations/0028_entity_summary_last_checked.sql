-- Scheduler bookkeeping for entity profile refreshes
--
-- last_updated is written by anything that touches the row, including the
-- page-view driven Wikidata enrichment in server/api/entities/enrich.get.ts,
-- so it cannot say when the scheduler last considered an entity: viewing an
-- entity page reset its staleness clock. last_checked is written only by
-- updateEntitySummary(), whether it wrote a version or skipped.

ALTER TABLE entity_summaries ADD COLUMN IF NOT EXISTS last_checked timestamp;

UPDATE entity_summaries SET last_checked = coalesce(generated_at, last_updated) WHERE last_checked IS NULL;

CREATE INDEX IF NOT EXISTS entity_summaries_last_checked_idx ON entity_summaries (last_checked DESC NULLS FIRST);
