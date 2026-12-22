-- Suppressed entities
--
-- Names removed on request (GDPR erasure, private individuals). When an entity
-- is deleted, its name goes here so storeArticleEntities() skips it instead of
-- recreating the profile the next time an article mentions the person.
-- Matched on (type, canonical_name), the same key entities uses.

CREATE TABLE IF NOT EXISTS suppressed_entities (
  type varchar(50) NOT NULL,
  canonical_name varchar(255) NOT NULL,
  reason text,
  requested_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY (type, canonical_name)
);
