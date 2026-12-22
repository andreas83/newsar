#!/usr/bin/env tsx
/**
 * Spike step 5 / approach C: covers built only from data the project already holds.
 *
 * No model, no copyrighted input, no generation latency, nothing to label under the
 * AI Act, and no model licence to worry about. Three designs per story so there is a
 * real choice rather than one strawman:
 *
 *   C1 outlet coverage strip  - who covered it, sized by article count, coloured by lean
 *   C2 entity constellation   - the story's entities, coloured by type, laid out
 *                               deterministically from the story id so it is stable
 *   C3 lean spectrum poster   - typographic, with the left/center/right distribution
 *
 * Rendered as SVG then rasterised with sharp, mirroring imageExtractor.ts (WebP q80).
 *
 * Usage: npx tsx server/scripts/spike/dataCovers.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import sharp from 'sharp'
import type { SpikeStory } from './pickStories'

const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')
const OUT_DIR = join(SPIKE_DIR, 'data')

const W = 768
const H = 448

// Entity type colours, matching the classes EntityLink.vue applies (Tailwind 600s).
const TYPE_COLOR: Record<string, string> = {
  person: '#2563eb',
  organization: '#16a34a',
  location: '#ea580c',
  event: '#9333ea',
  topic: '#0d9488',
}

// Lean colours, matching StoryCard.vue (left blue, center grey, right red).
const LEAN = {
  left: '#3b82f6',
  center: '#9ca3af',
  right: '#ef4444',
  unrated: '#4b5563',
}

const SERIF = 'DejaVu Serif, Georgia, serif'
const SANS = 'DejaVu Sans, Helvetica, sans-serif'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Greedy wrap using an average glyph width; good enough for layout at these sizes. */
function wrap(text: string, fontSize: number, maxWidth: number, ratio = 0.52): string[] {
  const charW = fontSize * ratio
  const perLine = Math.max(8, Math.floor(maxWidth / charW))
  const words = text.split(/\s+/)
  const lines: string[] = []
  let cur = ''
  for (const w of words) {
    if (!cur.length) cur = w
    else if ((cur + ' ' + w).length <= perLine) cur += ' ' + w
    else {
      lines.push(cur)
      cur = w
    }
  }
  if (cur) lines.push(cur)
  return lines
}

/** Deterministic PRNG so a story's cover never changes between renders. */
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function leanOf(bias: number | null): keyof typeof LEAN {
  if (bias === null || bias === undefined) return 'unrated'
  if (bias <= -0.2) return 'left'
  if (bias >= 0.2) return 'right'
  return 'center'
}

/* ------------------------------------------------------------------ C1 */
function coverOutletStrip(story: SpikeStory): string {
  const outlets = story.outlets.slice(0, 8)
  const total = outlets.reduce((n, o) => n + o.articleCount, 0) || 1

  const stripY = 250
  const stripH = 112
  let x = 48
  const tiles: string[] = []

  for (const o of outlets) {
    const w = Math.max(26, ((W - 96) * o.articleCount) / total)
    const color = LEAN[leanOf(o.knownBias)]
    tiles.push(`
    <rect x="${x.toFixed(1)}" y="${stripY}" width="${(w - 3).toFixed(1)}" height="${stripH}" rx="3" fill="${color}" opacity="0.92"/>
    <text x="${(x + 10).toFixed(1)}" y="${stripY + 26}" font-family="${SANS}" font-size="13" font-weight="bold" fill="#0b1120">${esc(
      o.articleCount.toString()
    )}</text>`)
    if (w > 74) {
      tiles.push(`
    <text x="${(x + 10).toFixed(1)}" y="${stripY + stripH - 12}" font-family="${SANS}" font-size="11" fill="#0b1120" opacity="0.85">${esc(
        o.publisher.length > Math.floor(w / 7) ? o.publisher.slice(0, Math.floor(w / 7)) : o.publisher
      )}</text>`)
    }
    x += w
  }

  const headline = wrap(story.headline, 31, W - 96, 0.5).slice(0, 3)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#0f172a"/>
  <rect x="0" y="0" width="${W}" height="5" fill="#e2e8f0" opacity="0.15"/>
  <text x="48" y="60" font-family="${SANS}" font-size="12" letter-spacing="2.5" fill="#64748b">COVERAGE ACROSS ${
    story.outlets.length
  } OUTLETS</text>
  ${headline
    .map(
      (line, i) =>
        `<text x="48" y="${110 + i * 40}" font-family="${SERIF}" font-size="31" fill="#f1f5f9">${esc(line)}</text>`
    )
    .join('\n  ')}
  ${tiles.join('')}
  <text x="48" y="${stripY + stripH + 34}" font-family="${SANS}" font-size="13" fill="#94a3b8">${esc(
    story.region || 'Global'
  )} &#183; ${story.articleCount} articles</text>
  <g transform="translate(${W - 48}, ${stripY + stripH + 34})">
    <text text-anchor="end" font-family="${SANS}" font-size="12" fill="#64748b">tile width = articles &#183; colour = outlet lean</text>
  </g>
</svg>`
}

/* ------------------------------------------------------------------ C2 */
function coverConstellation(story: SpikeStory): string {
  const rnd = mulberry32(story.id)
  const ents = story.entities.slice(0, 6)
  const maxRel = Math.max(...ents.map((e) => e.relevance), 0.0001)

  // Scatter nodes in the upper area, nudged apart so labels stay readable.
  const nodes = ents.map((e, i) => {
    const angle = (i / ents.length) * Math.PI * 2 + rnd() * 0.9
    const radius = 78 + rnd() * 74
    return {
      ...e,
      x: W / 2 + Math.cos(angle) * radius * 1.45,
      y: 185 + Math.sin(angle) * radius * 0.72,
      r: 13 + (e.relevance / maxRel) * 20,
    }
  })

  const edges: string[] = []
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (rnd() > 0.55) continue
      edges.push(
        `<line x1="${nodes[i].x.toFixed(1)}" y1="${nodes[i].y.toFixed(1)}" x2="${nodes[j].x.toFixed(
          1
        )}" y2="${nodes[j].y.toFixed(1)}" stroke="#334155" stroke-width="1.2"/>`
      )
    }
  }

  const circles = nodes
    .map(
      (n) => `
    <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${n.r.toFixed(1)}" fill="${
        TYPE_COLOR[n.type] || '#64748b'
      }" opacity="0.88"/>
    <text x="${n.x.toFixed(1)}" y="${(n.y + n.r + 16).toFixed(1)}" text-anchor="middle" font-family="${SANS}" font-size="12" fill="#cbd5e1">${esc(
        n.name.length > 22 ? n.name.slice(0, 21) + '…' : n.name
      )}</text>`
    )
    .join('')

  const headline = wrap(story.headline, 21, W - 96, 0.5).slice(0, 2)
  const legend = [...new Set(ents.map((e) => e.type))]
    .map(
      (t, i) =>
        `<circle cx="${52 + i * 112}" cy="46" r="5" fill="${TYPE_COLOR[t] || '#64748b'}"/>
     <text x="${64 + i * 112}" y="50" font-family="${SANS}" font-size="11" fill="#94a3b8">${esc(t)}</text>`
    )
    .join('\n  ')

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#0b1120"/>
  ${legend}
  ${edges.join('\n  ')}
  ${circles}
  <rect x="0" y="${H - 96}" width="${W}" height="96" fill="#0b1120" opacity="0.92"/>
  ${headline
    .map(
      (line, i) =>
        `<text x="48" y="${H - 58 + i * 28}" font-family="${SERIF}" font-size="21" fill="#e2e8f0">${esc(line)}</text>`
    )
    .join('\n  ')}
</svg>`
}

/* ------------------------------------------------------------------ C3 */
function coverLeanPoster(story: SpikeStory): string {
  const c = story.coverage
  const total = c.left + c.center + c.right + c.unrated || 1
  const barY = 336
  const barH = 30
  let x = 48
  const segments: string[] = []

  for (const [key, count] of [
    ['left', c.left],
    ['center', c.center],
    ['right', c.right],
    ['unrated', c.unrated],
  ] as Array<[keyof typeof LEAN, number]>) {
    if (!count) continue
    const w = ((W - 96) * count) / total
    segments.push(
      `<rect x="${x.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="${barH}" fill="${LEAN[key]}"/>`
    )
    if (w > 46) {
      segments.push(
        `<text x="${(x + w / 2).toFixed(1)}" y="${barY + 20}" text-anchor="middle" font-family="${SANS}" font-size="12" font-weight="bold" fill="#ffffff">${count}</text>`
      )
    }
    x += w
  }

  const headline = wrap(story.headline, 38, W - 96, 0.52).slice(0, 4)
  const date = new Date(story.lastUpdated).toISOString().slice(0, 10)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#faf7f2"/>
  <rect x="48" y="44" width="56" height="4" fill="#111827"/>
  <text x="48" y="78" font-family="${SANS}" font-size="11" letter-spacing="2.5" fill="#6b7280">${esc(
    (story.region || 'GLOBAL').toUpperCase()
  )} &#183; ${esc(date)}</text>
  ${headline
    .map(
      (line, i) =>
        `<text x="48" y="${132 + i * 44}" font-family="${SERIF}" font-size="38" fill="#111827">${esc(line)}</text>`
    )
    .join('\n  ')}
  ${segments.join('\n  ')}
  <text x="48" y="${barY + barH + 26}" font-family="${SANS}" font-size="12" fill="#6b7280">left &#183; center &#183; right &#183; unrated across ${
    story.outlets.length
  } outlets, ${story.articleCount} articles</text>
</svg>`
}

const DESIGNS: Record<string, { label: string; render: (s: SpikeStory) => string; note: string }> = {
  c1: {
    label: 'Outlet coverage strip',
    render: coverOutletStrip,
    note: 'Tile width and colour both come from real data.',
  },
  c2: {
    label: 'Entity constellation',
    render: coverConstellation,
    // Honesty caveat: only node size (relevance) and colour (type) are real. Positions
    // and edges are seeded noise. For a project about disinformation, shipping a graph
    // whose lines imply relationships that were never measured is not defensible --
    // this must be wired to entity_relationships before it could be used.
    note: 'WARNING: node size and colour are real, but the LINES AND POSITIONS ARE FABRICATED.',
  },
  c3: {
    label: 'Lean spectrum poster',
    render: coverLeanPoster,
    note: 'Headline and lean distribution both come from real data.',
  },
}

async function main() {
  const stories: SpikeStory[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'stories.json'), 'utf-8'))
  mkdirSync(OUT_DIR, { recursive: true })

  const manifest: any[] = []

  for (const story of stories) {
    for (const [key, design] of Object.entries(DESIGNS)) {
      const id = `s${story.id}-${key}`
      const svg = design.render(story)
      writeFileSync(join(OUT_DIR, `${id}.svg`), svg)

      const t0 = Date.now()
      // Same conversion settings as server/services/imageExtractor.ts.
      const buf = await sharp(Buffer.from(svg)).webp({ quality: 80 }).toBuffer()
      const ms = Date.now() - t0
      writeFileSync(join(OUT_DIR, `${id}.webp`), buf)

      manifest.push({
        id,
        story_id: story.id,
        variant: `C:${key}`,
        label: design.label,
        note: design.note,
        file: `${id}.webp`,
        bytes: buf.length,
        seconds: +(ms / 1000).toFixed(3),
      })
      console.log(`${id.padEnd(16)} ${design.label.padEnd(24)} ${(buf.length / 1024).toFixed(1)} KB  ${ms} ms`)
    }
  }

  writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2))
  console.log(`\nWrote ${manifest.length} data covers -> ${OUT_DIR}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
