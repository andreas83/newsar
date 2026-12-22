#!/usr/bin/env tsx
/**
 * Spike step 1: pick the sample stories and freeze everything the other steps need
 * into storage/images/spike/stories.json, so prompts, covers and the comparison page
 * all describe the same three stories without re-querying.
 *
 * Three deliberately different characters:
 *   people       - person-dominant politics; the hardest case for likeness
 *   place_event  - a concrete physical event with a location; the best case for img2img
 *   abstract     - no photographable subject at all
 *
 * Note: story_entities.is_primary marks exactly ONE entity per story, so entities are
 * ranked by relevance instead.
 *
 * Usage: npx tsx server/scripts/spike/pickStories.ts [storyId:category ...]
 */
import { config } from 'dotenv'
import { writeFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { getDatabase, closeDatabase } from '../../database/db'
import { sql } from 'drizzle-orm'

config()

const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')

const DEFAULT_PICKS: Array<{ id: number; category: string }> = [
  { id: 6652646, category: 'people' },
  { id: 6651735, category: 'place_event' },
  { id: 6652734, category: 'abstract' },
]

export interface SpikeEntity {
  name: string
  type: string
  subtype: string | null
  relevance: number
}

export interface SpikeOutlet {
  publisher: string
  knownBias: number | null
  articleCount: number
}

export interface SpikeStory {
  id: number
  category: string
  headline: string
  lede: string
  background: string | null
  region: string | null
  articleCount: number
  timeSpanHours: number | null
  lastUpdated: string
  coverage: {
    left: number
    center: number
    right: number
    unrated: number
    totalSources: number
  }
  entities: SpikeEntity[]
  outlets: SpikeOutlet[]
  sourcePhoto: {
    articleId: number
    articleTitle: string
    publisher: string | null
    articleUrl: string
    webPath: string
    filePath: string
  } | null
}

async function collect(storyId: number, category: string): Promise<SpikeStory> {
  const db = getDatabase()

  const head = await db.execute(sql`
    SELECT n.headline, n.lede, n.background,
           s.primary_region, s.article_count, s.time_span_hours, s.last_updated
      FROM story_narratives n
      JOIN stories s ON s.id = n.story_id
     WHERE n.story_id = ${storyId}
  `)
  if (!head.rows.length) throw new Error(`story ${storyId} has no narrative`)
  const h = head.rows[0] as any

  const cov = await db.execute(sql`
    SELECT left_count, center_count, right_count, unrated_count, total_sources
      FROM story_coverage WHERE story_id = ${storyId}
  `)
  const c = (cov.rows[0] || {}) as any

  const ents = await db.execute(sql`
    SELECT e.name, e.type, e.subtype, se.relevance
      FROM story_entities se
      JOIN entities e ON e.id = se.entity_id
     WHERE se.story_id = ${storyId}
     ORDER BY se.relevance DESC
     LIMIT 8
  `)

  const outlets = await db.execute(sql`
    SELECT COALESCE(f.publisher, f.name) AS publisher,
           f.known_bias,
           count(*)::int AS article_count
      FROM story_members sm
      JOIN articles a ON a.id = sm.article_id
      JOIN feeds f ON f.id = a.feed_id
     WHERE sm.story_id = ${storyId}
     GROUP BY COALESCE(f.publisher, f.name), f.known_bias
     ORDER BY count(*) DESC
     LIMIT 14
  `)

  // Prefer the representative article's photo, else any member photo.
  const photo = await db.execute(sql`
    SELECT a.id, a.title, a.url, a.image_local_path, COALESCE(f.publisher, f.name) AS publisher
      FROM story_members sm
      JOIN articles a ON a.id = sm.article_id
      JOIN feeds f ON f.id = a.feed_id
     WHERE sm.story_id = ${storyId}
       AND a.image_local_path IS NOT NULL
       AND a.image_fetch_status = 'success'
     ORDER BY sm.is_representative DESC NULLS LAST, a.published_at DESC
     LIMIT 1
  `)

  let sourcePhoto: SpikeStory['sourcePhoto'] = null
  if (photo.rows.length) {
    const p = photo.rows[0] as any
    // image_local_path is a web path like /images/articles/<file>; nginx aliases
    // /images/ to storage/images/, so strip the prefix to get the file on disk.
    const webPath: string = p.image_local_path
    const filePath = join(process.cwd(), 'storage', 'images', webPath.replace(/^\/images\//, ''))
    if (existsSync(filePath)) {
      sourcePhoto = {
        articleId: p.id,
        articleTitle: p.title,
        publisher: p.publisher,
        articleUrl: p.url,
        webPath,
        filePath,
      }
    } else {
      console.warn(`  ! photo row exists but file missing: ${filePath}`)
    }
  }

  return {
    id: storyId,
    category,
    headline: h.headline,
    lede: h.lede,
    background: h.background,
    region: h.primary_region,
    articleCount: h.article_count,
    timeSpanHours: h.time_span_hours,
    lastUpdated: new Date(h.last_updated).toISOString(),
    coverage: {
      left: c.left_count ?? 0,
      center: c.center_count ?? 0,
      right: c.right_count ?? 0,
      unrated: c.unrated_count ?? 0,
      totalSources: c.total_sources ?? 0,
    },
    entities: (ents.rows as any[]).map((e) => ({
      name: e.name,
      type: e.type,
      subtype: e.subtype,
      relevance: e.relevance,
    })),
    outlets: (outlets.rows as any[]).map((o) => ({
      publisher: o.publisher,
      knownBias: o.known_bias,
      articleCount: o.article_count,
    })),
    sourcePhoto,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const picks = args.length
    ? args.map((a) => {
        const [id, category] = a.split(':')
        return { id: Number(id), category: category || 'unspecified' }
      })
    : DEFAULT_PICKS

  mkdirSync(SPIKE_DIR, { recursive: true })

  const stories: SpikeStory[] = []
  for (const pick of picks) {
    console.log(`Collecting story ${pick.id} (${pick.category})...`)
    const story = await collect(pick.id, pick.category)
    console.log(`  "${story.headline.slice(0, 70)}"`)
    console.log(
      `  ${story.articleCount} articles, ${story.outlets.length} outlets, ` +
        `${story.entities.length} entities, photo: ${story.sourcePhoto ? 'yes' : 'NONE'}`
    )
    stories.push(story)
  }

  const out = join(SPIKE_DIR, 'stories.json')
  writeFileSync(out, JSON.stringify(stories, null, 2))
  console.log(`\nWrote ${stories.length} stories -> ${out}`)

  await closeDatabase()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
