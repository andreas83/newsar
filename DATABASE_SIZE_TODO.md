# Database Size — Findings and TODO

**Audited:** 2026-11-02 · **Database:** `newsar` on PostgreSQL 15.19 (upgraded from 13.23 the same night)

## Summary

The database was **9242 MB**. It is now **4112 MB**. Nothing was deleted — roughly
**5.1 GB of it was dead space**, and the PostgreSQL 13 → 15 major upgrade reclaimed all of
it as a side effect, because `pg_upgradecluster` defaults to the dump/restore method and
that rewrites every heap, TOAST segment and index from scratch.

**The space came back for free. The causes did not go away.** Every mechanism that produced
those 5.1 GB is still in the application, so the bloat will re-accumulate at the same rate
unless the items below are addressed. That is what this document is for.

| Relation | Before | After | Reclaimed |
|---|---:|---:|---:|
| `entity_relationships` | 2594 MB | **386 MB** | 2208 MB |
| `story_entities` | 1509 MB | ~5 MB | ~1504 MB |
| `story_coverage` | 939 MB | ~2 MB | ~937 MB |
| `articles` | 1704 MB | 1406 MB | 298 MB |
| `article_embeddings` | 959 MB | 961 MB | 0 — was never bloated |

`article_embeddings` is the control case: 119,609 rows × `vector(768)` = 3080 B each = exactly
2 TOAST chunks per row, measured at 238,978 chunks against 238,868 predicted. Zero waste. The
embeddings were never the problem.

---

## P1 — Stop re-creating the bloat

### [ ] Replace the delete-and-reinsert story-graph rebuild with UPSERT

`story_entities` holds **36,269 rows** and has absorbed **10,982,984 inserts and 10,978,791
deletes**. `story_members` holds 41,421 rows against 10,160,604 inserts and 10,155,742 deletes.
Some job rebuilds the entire story graph by emptying the tables and refilling them, over and
over. B-tree pages are only recycled lazily, so this is what grew 4.7 MB of actual rows into
**1504 MB of index**.

Change the rebuild to `INSERT ... ON CONFLICT DO UPDATE` and delete only rows that genuinely
disappeared. Without this, the ~2.4 GB on these two tables comes back.

### [ ] Stop rewriting `entity_relationships.shared_articles` on every pass

**38,975,310 updates against 398,115 rows** — about 98 full rewrites of each row's jsonb. Since
the jsonb is TOASTed, each rewrite orphans a TOAST chunk set, which is how 142 MB of live chunks
ended up in a 1371 MB TOAST file. Accumulate the value in memory and write once per run, or
write only when the content actually changed.

### [ ] Tune autovacuum per table on the churn-heavy relations

Autovacuum is entirely at defaults (`scale_factor` 0.2, `naptime` 60s, `cost_delay` 2ms,
3 workers) and **no table has any per-table setting** — `reloptions` is NULL everywhere except
`lists=100` on the ivfflat index. At 0.2, `entity_relationships` needs ~79,400 dead tuples before
a vacuum triggers, so ~20% bloat is the *designed* steady state, not an anomaly.

```sql
ALTER TABLE story_entities        SET (autovacuum_vacuum_scale_factor = 0.02);
ALTER TABLE story_coverage        SET (autovacuum_vacuum_scale_factor = 0.02);
ALTER TABLE stories               SET (autovacuum_vacuum_scale_factor = 0.02);
ALTER TABLE story_members         SET (autovacuum_vacuum_scale_factor = 0.02);
ALTER TABLE entity_relationships  SET (autovacuum_vacuum_scale_factor = 0.05);
```

This is damage control, not a fix — it bounds the bloat but does not stop the churn. Do it
*alongside* the two items above, not instead of them.

---

## P2 — The only table with genuinely unbounded growth

### [ ] Add a retention policy to `stock_prices`

Ingest changed character in **May 2026**, from daily closes to intraday polling — a **55× jump**:

```
2025-05 .. 2026-04:  ~3,400-4,100 rows/month
2026-05: 211,778     2026-08: 212,797
2026-06: 224,422     2026-09: 200,346
2026-07: 234,127     2026-10: 224,404
```

- 1,352,865 rows total; 97% of them from 2026-05 onward
- **`n_tup_del = 0` — nothing has ever been deleted**
- **725,310 rows (54%) are older than 90 days** (verified 2026-11-02)
- Growth ≈ 220k rows/month ≈ **56 MB/month ≈ 670 MB/year, forever**

There is **no retention mechanism anywhere in this database**: no `pg_cron`, no partitioned
tables, no cleanup triggers, no scheduled deletes. Every other table grows with content
(~8,000 articles/month → ~13 MB/month across `keywords`, `article_entities`, `article_claims`),
which is acceptable. `stock_prices` grows with *time*, which is not.

Decide the window (90 days keeps ~627k rows and frees ~184 MB), then either add a scheduled
delete or convert the table to monthly partitions and detach old ones — partitioning is the
better answer, because `DELETE` alone leaves the space inside the file and needs a follow-up
`VACUUM FULL` to actually return it.

---

## P3 — Dead weight

### [ ] Drop the unused GIN trigram indexes on `articles` — ~673 MB

Over the eight weeks to 2026-11-02:

| Index | Size | Scans |
|---|---:|---:|
| `articles_full_content_trgm_idx` | 428.1 MB | 24 |
| `articles_content_trgm_idx` | 190.9 MB | 23 |
| `articles_title_trgm_idx` | 54.3 MB | 32 |

673 MB to serve ~79 lookups. Dropping them removes fuzzy substring search until rebuilt.
**See the caveat below before acting** — the app was stopped during part of the window.

### [ ] Drop exact-duplicate and never-scanned indexes — ~155 MB

| Drop | Keep instead | Saves |
|---|---|---:|
| `idx_stock_prices_watchlist_fetched` (0 scans) | `idx_stock_prices_watchlist_fetched_unique` (1.08M scans) | 72.0 MB |
| `keywords_score_idx` (0 scans) | — | 27.3 MB |
| `articles_url_idx` | `articles_url_unique` constraint | 22.3 MB |
| `keywords_keyword_idx` (1 scan) | — | 21.6 MB |
| `entity_relationships_metadata_gin_idx` (0 scans, column is 99.87% NULL) | — | 16.7 MB |
| `classifications_{sensationalism,fact_opinion_ratio,propaganda_risk}_idx` (all 0) | — | 13.0 MB |
| `entity_summaries_last_updated_idx` (0 scans) | — | 6.5 MB |
| `entity_summaries_entity_id_idx` | `entity_summaries_entity_id_unique` (1.06B scans) | 5.4 MB |
| `article_claims_claim_type_idx` (0 scans) | — | 5.0 MB |
| `article_embeddings_article_id_unique` | `article_embeddings_article_id_idx` | 3.1 MB |

`entity_relationships_metadata_gin_idx` is the cleanest: never scanned, on a column that is
almost entirely NULL.

### [ ] Decide what `stories.centroid_embedding` is for

**0 of 7,291 rows are populated** (verified 2026-11-02). The column and whatever story-centroid
feature was planned around it are dead. It costs nothing today. Either implement it or drop it,
but don't leave it as a trap for the next person reading the schema.

---

## P4 — Optional

### [ ] Consider migrating embeddings to `halfvec(768)` — ~470 MB

The PG15 upgrade installed **pgvector 0.8.7** (packaged, from PGDG) in place of the hand-built
0.5.1, so `halfvec` is now available. Converting `article_embeddings.embedding` roughly halves
both the 472 MB of vector data and the 479 MB ivfflat index. For cosine similarity the precision
loss is normally negligible, but this is DDL plus an index rebuild on live data — verify recall
on a sample of real queries first.

Note the ivfflat index stores a full copy of every vector, so its ~479 MB is inherent. Tuning
`lists` will not shrink it; only a narrower type will.

### [ ] One article is future-dated

`published_at = 2026-12-25`, one row. A feed is emitting bad dates; worth a guard on ingest.

---

## Caveat on the index numbers — read before dropping anything

The scan counts above come from a snapshot taken 2026-11-02, covering the eight weeks since
statistics were last reset on 2026-09-09. Two things limit them:

1. **`newsar` and `newsar-worker` were stopped for part of that window** (deliberately, for the
   database upgrade, and the app is private/not publicly reachable at the moment). Real usage is
   therefore understated — especially for search paths a user would exercise.
2. **The upgrade restarted the counters.** The new cluster's `pg_stat_user_indexes` began at zero
   when it started serving. The eight weeks of history cannot be re-derived; the tables above are
   the only surviving record, which is why they are written down here in full.

So: before dropping an index, let the app run normally for a few weeks and re-check
`pg_stat_user_indexes.idx_scan` against this list. An index that is unused while the app is
switched off proves nothing.

Also note the bloat figures were derived from catalog arithmetic (live rows × key width,
`relpages`, rows-per-page) plus one 1% `TABLESAMPLE`, not from `pgstattuple` — which is available
but not installed. The one exception is the `entity_relationships` TOAST figure, which was a hard
lower bound from the live-chunk ceiling. The post-upgrade sizes in the summary table are measured
and exact.

---

## Already done (2026-11-02, no action needed)

- [x] PostgreSQL 13.23 → **15.19**, dump/restore method, verified: 49 tables, **5,189,210 rows
      identical** on both clusters, zero errors in the upgrade log.
- [x] pgvector 0.5.1 (hand-built, owned by no package) → **0.8.7 from the `postgresql-15-pgvector`
      package**. The extension is now tracked by apt and will survive future major upgrades.
- [x] ~5.1 GB of bloat reclaimed as a side effect of the upgrade.
- [x] ivfflat index rebuilt; vector distance queries verified working.
- [x] The old 13 cluster is retained, stopped, on port 5433 as a rollback.
