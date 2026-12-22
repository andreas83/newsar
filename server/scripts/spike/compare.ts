#!/usr/bin/env tsx
/**
 * Spike step 6: build the single comparison page.
 *
 * Reads everything the earlier steps froze to disk and writes
 * storage/images/spike/compare.html, which nginx serves at /images/spike/compare.html.
 *
 * Usage: npx tsx server/scripts/spike/compare.ts
 */
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'fs'
import { join, basename } from 'path'
import type { SpikeStory } from './pickStories'
import type { StoryPrompts } from './buildPrompts'

const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')
const GEN_DIR = join(SPIKE_DIR, 'gen')
const DATA_DIR = join(SPIKE_DIR, 'data')

/** 63-bit hashes: two unrelated images sit near 31-32, so that is "no relationship". */
const PHASH_BITS = 63
function verdict(distance: number): { label: string; cls: string } {
  if (distance < 12) return { label: 'composition intact', cls: 'bad' }
  if (distance <= 24) return { label: 'partly carried over', cls: 'warn' }
  return { label: 'effectively unrelated', cls: 'good' }
}

const MODEL_META: Record<string, { label: string; licence: string; commercial: boolean }> = {
  'rupeshs/sd-turbo-openvino': {
    label: 'SD-Turbo',
    licence: 'Stability research licence',
    commercial: false,
  },
  'rupeshs/flux2-klein-4b-int4-ov': {
    label: 'FLUX.2 klein 4B',
    licence: 'Apache-2.0',
    commercial: true,
  },
}

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function kb(file: string): string {
  try {
    return (statSync(file).size / 1024).toFixed(0) + ' KB'
  } catch {
    return '-'
  }
}

function card(opts: {
  src: string
  title: string
  sub: string
  meta: string[]
  badge?: { label: string; cls: string }
  note?: string
}): string {
  return `
      <figure class="card">
        <img src="${opts.src}" alt="${esc(opts.title)}" loading="lazy"/>
        <figcaption>
          <div class="ctitle">${esc(opts.title)}</div>
          <div class="csub">${esc(opts.sub)}</div>
          ${opts.badge ? `<div class="badge ${opts.badge.cls}">${esc(opts.badge.label)}</div>` : ''}
          <div class="cmeta">${opts.meta.map((m) => `<span>${esc(m)}</span>`).join('')}</div>
          ${opts.note ? `<div class="cnote">${esc(opts.note)}</div>` : ''}
        </figcaption>
      </figure>`
}

function main() {
  const stories: SpikeStory[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'stories.json'), 'utf-8'))
  const prompts: StoryPrompts[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'prompts.json'), 'utf-8'))
  const promptById = new Map(prompts.map((p) => [p.storyId, p]))

  // Merge every timings file present, so one model's run never hides another's.
  const timings: any[] = []
  for (const f of readdirSync(GEN_DIR).filter((f) => f.startsWith('timings') && f.endsWith('.json'))) {
    try {
      timings.push(...JSON.parse(readFileSync(join(GEN_DIR, f), 'utf-8')))
    } catch {
      /* ignore unreadable */
    }
  }
  const byId = new Map(timings.map((t) => [t.id, t]))

  const fidelityRaw = existsSync(join(SPIKE_DIR, 'fidelity.json'))
    ? JSON.parse(readFileSync(join(SPIKE_DIR, 'fidelity.json'), 'utf-8'))
    : {}
  const fidelity: Record<string, { distance: number }> = fidelityRaw.measurements || fidelityRaw
  const unrelatedBaseline: number | null = fidelityRaw.unrelatedBaseline ?? null

  const faceTest: any = existsSync(join(SPIKE_DIR, 'facetest.json'))
    ? JSON.parse(readFileSync(join(SPIKE_DIR, 'facetest.json'), 'utf-8'))
    : null

  const dataManifest: any[] = existsSync(join(DATA_DIR, 'manifest.json'))
    ? JSON.parse(readFileSync(join(DATA_DIR, 'manifest.json'), 'utf-8'))
    : []

  const okTimings = [...byId.values()].filter((t) => t.ok)
  const avg = (rows: any[]) =>
    rows.length ? (rows.reduce((n, r) => n + r.seconds, 0) / rows.length).toFixed(1) : '-'
  const aAvg = avg(okTimings.filter((t) => t.task === 'text_to_image'))
  const bAvg = avg(okTimings.filter((t) => t.task !== 'text_to_image'))
  const cAvg = dataManifest.length
    ? (dataManifest.reduce((n, d) => n + d.seconds, 0) / dataManifest.length).toFixed(2)
    : '-'

  const distances = Object.values(fidelity).map((f) => f.distance)

  let faceSection = ''
  if (faceTest) {
    const cards = [
      card({
        src: `../articles/${basename(faceTest.source.file)}`,
        title: 'Source press photo',
        sub: `${faceTest.source.credit} - reference only`,
        meta: [`${(faceTest.source.bytes / 1024).toFixed(0)} KB`, 'copyrighted'],
        note: `${faceTest.source.subject}. Two large, sharp foreground faces, plus the outlet logo burned in.`,
      }),
      ...faceTest.results.map((r: any) =>
        card({
          src: `facetest/${r.file}`,
          title: `img2img &#183; strength ${r.strength}`,
          sub: 'SD-Turbo, same prompt as approach A',
          badge: verdict(r.distance),
          meta: [`pHash ${r.distance}/${PHASH_BITS}`, `${(r.bytes / 1024).toFixed(0)} KB`],
          note: r.observed,
        })
      ),
    ]
    faceSection = `
  <section class="story facetest">
    <div class="shead">
      <span class="tag warnTag">the clearest evidence here</span>
      <h2>Face test: does img2img reliably remove likenesses?</h2>
      <p class="meta">In the main grid the img2img column lost its faces at strength 0.55 &#8212; but that
        photo showed campaign billboards, so the faces were small, flat and already a photo of a photo.
        This repeats the sweep on the hard case.</p>
      <p class="callout">It does not. At 0.55 both men stay recognisable, the result is photorealistic
        rather than illustrative, and the outlet's logo is reproduced almost verbatim &#8212; even though
        <em>realistic face</em>, <em>identifiable person</em>, <em>watermark</em> and <em>logo</em> were all
        in the negative prompt. Losing the likeness needs 0.75; losing the composition needs 0.9.
        A photoreal AI image of identifiable real people in a news context is also what the EU AI Act's
        Art. 50(4) disclosure duty is aimed at, which the stylised output escapes and this does not.</p>
      <p class="callout second">Second problem: your sources are <code>og:image</code> social cards, and
        publishers burn their logo into them. Every source photo in this spike has one. So img2img at any
        usable strength either reproduces the outlet's trademark or leaves a text-shaped smear where it was.</p>
    </div>
    <div class="grid">${cards.join('')}</div>
  </section>`
  }

  const sections: string[] = []

  for (const story of stories) {
    const p = promptById.get(story.id)
    const cards: string[] = []

    // Original press photo, for reference only.
    if (story.sourcePhoto) {
      cards.push(
        card({
          src: `../articles/${basename(story.sourcePhoto.filePath)}`,
          title: 'Source press photo',
          sub: `${story.sourcePhoto.publisher || 'unknown outlet'} - reference only`,
          meta: [kb(story.sourcePhoto.filePath), 'copyrighted'],
          note: 'Carries a burned-in outlet logo, as all three source photos do.',
        })
      )
    }

    // Approach A, then B, then C.
    const mine = [...byId.values()].filter((t) => t.story_id === story.id)
    const aRows = mine.filter((t) => t.task === 'text_to_image').sort((x, y) => x.id.localeCompare(y.id))
    const bRows = mine.filter((t) => t.task !== 'text_to_image').sort((x, y) => (x.strength || 0) - (y.strength || 0))

    for (const t of aRows) {
      const m = MODEL_META[t.model] || { label: t.model, licence: '?', commercial: false }
      if (!t.ok) {
        cards.push(`
      <figure class="card failed">
        <div class="ph">generation failed</div>
        <figcaption><div class="ctitle">A &#183; ${esc(m.label)}</div>
        <div class="csub">${esc(t.variant || '')}</div>
        <div class="cnote">${esc((t.error || '').slice(0, 120))}</div></figcaption>
      </figure>`)
        continue
      }
      cards.push(
        card({
          src: `gen/${t.file}`,
          title: `A &#183; text-to-image`,
          sub: `${m.label} &#183; ${t.variant}`,
          meta: [`${t.seconds}s`, kb(join(GEN_DIR, t.file)), m.commercial ? 'Apache-2.0' : 'non-commercial'],
          note: 'No copyrighted input.',
        })
      )
    }

    for (const t of bRows) {
      const m = MODEL_META[t.model] || { label: t.model, licence: '?', commercial: false }
      if (!t.ok) {
        cards.push(`
      <figure class="card failed">
        <div class="ph">generation failed</div>
        <figcaption><div class="ctitle">B &#183; ${esc(m.label)}</div>
        <div class="csub">${esc(t.variant || '')}</div>
        <div class="cnote">${esc((t.error || '').slice(0, 120))}</div></figcaption>
      </figure>`)
        continue
      }
      const f = fidelity[t.id]
      cards.push(
        card({
          src: `gen/${t.file}`,
          title: `B &#183; img2img`,
          sub: `${m.label} &#183; strength ${t.strength}`,
          badge: f ? verdict(f.distance) : undefined,
          meta: [
            `${t.seconds}s`,
            kb(join(GEN_DIR, t.file)),
            f ? `pHash ${f.distance}/${PHASH_BITS}` : 'pHash n/a',
          ],
          note: 'Press photo used as input.',
        })
      )
    }

    for (const d of dataManifest.filter((d) => d.story_id === story.id)) {
      cards.push(
        card({
          src: `data/${d.file}`,
          title: `C &#183; ${d.label}`,
          sub: 'built from story data only',
          meta: [`${d.seconds}s`, `${(d.bytes / 1024).toFixed(0)} KB`, 'no model'],
          note: d.note || 'No model, no copyrighted input, nothing to label.',
        })
      )
    }

    sections.push(`
  <section class="story">
    <div class="shead">
      <span class="tag">${esc(story.category)}</span>
      <h2>${esc(story.headline)}</h2>
      <p class="meta">${esc(story.region || 'Global')} &#183; ${story.articleCount} articles &#183;
        ${story.outlets.length} outlets &#183; lean ${story.coverage.left}L / ${story.coverage.center}C /
        ${story.coverage.right}R / ${story.coverage.unrated} unrated</p>
      ${
        p
          ? `<details><summary>Prompt used (scene via ${esc(p.source)})</summary>
             <p class="prompt"><strong>Scene:</strong> ${esc(p.scene)}</p>
             <p class="prompt"><strong>A1:</strong> ${esc(p.variants.a1?.prompt || '')}</p>
             <p class="prompt"><strong>A2:</strong> ${esc(p.variants.a2?.prompt || '')}</p>
             <p class="prompt"><strong>Negative:</strong> ${esc(p.negativePrompt)}</p></details>`
          : ''
      }
    </div>
    <div class="grid">${cards.join('')}</div>
  </section>`)
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex, nofollow"/>
<title>Newsar story covers - three approaches compared</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; background:#0b1120; color:#e2e8f0;
         font-family: -apple-system, "Segoe UI", "DejaVu Sans", system-ui, sans-serif; line-height:1.55; }
  .wrap { max-width:1500px; margin:0 auto; padding:40px 28px 90px; }
  h1 { font-family:"DejaVu Serif",Georgia,serif; font-size:30px; margin:0 0 6px; }
  .lede { color:#94a3b8; max-width:880px; margin:0 0 26px; }
  .lede strong { color:#e2e8f0; }
  table { border-collapse:collapse; width:100%; margin:22px 0 34px; font-size:14px; }
  th,td { text-align:left; padding:9px 12px; border-bottom:1px solid #1e293b; vertical-align:top; }
  th { color:#94a3b8; font-weight:600; font-size:12px; letter-spacing:.06em; text-transform:uppercase; }
  .story { margin:46px 0 0; padding-top:26px; border-top:1px solid #1e293b; }
  .shead h2 { font-family:"DejaVu Serif",Georgia,serif; font-size:21px; margin:8px 0 4px; }
  .tag { display:inline-block; background:#1e293b; color:#93c5fd; font-size:11px; letter-spacing:.1em;
         text-transform:uppercase; padding:3px 9px; border-radius:3px; }
  .meta { color:#64748b; font-size:13px; margin:0 0 10px; }
  details { margin:6px 0 16px; }
  summary { cursor:pointer; color:#60a5fa; font-size:13px; }
  .prompt { font-size:12.5px; color:#94a3b8; margin:7px 0; max-width:1000px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(290px,1fr)); gap:18px; }
  .card { margin:0; background:#111a2e; border:1px solid #1e293b; border-radius:7px; overflow:hidden; }
  .card img { width:100%; display:block; aspect-ratio:768/448; object-fit:cover; background:#0b1120; }
  .card.failed .ph { aspect-ratio:768/448; display:flex; align-items:center; justify-content:center;
                     color:#7f1d1d; background:#1a1014; font-size:13px; }
  figcaption { padding:11px 13px 13px; }
  .ctitle { font-weight:600; font-size:13.5px; }
  .csub { color:#94a3b8; font-size:12.5px; margin-top:1px; }
  .cmeta { margin-top:7px; display:flex; flex-wrap:wrap; gap:7px; }
  .cmeta span { background:#0b1120; border:1px solid #1e293b; color:#94a3b8;
                font-size:11px; padding:2px 7px; border-radius:3px; }
  .cnote { color:#64748b; font-size:11.5px; margin-top:7px; }
  .badge { display:inline-block; margin-top:8px; font-size:11px; padding:3px 8px; border-radius:3px; font-weight:600; }
  .badge.bad  { background:#450a0a; color:#fca5a5; }
  .badge.warn { background:#451a03; color:#fdba74; }
  .badge.good { background:#052e16; color:#86efac; }
  .facetest { background:#120d14; margin-left:-18px; margin-right:-18px; padding:26px 18px 6px; border-radius:9px;
              border:1px solid #3f1d2b; border-top:1px solid #3f1d2b; }
  .warnTag { background:#450a0a; color:#fca5a5; }
  .callout { background:#1a1014; border-left:3px solid #b91c1c; padding:11px 14px; margin:12px 0;
             color:#e7d5d5; font-size:13.5px; max-width:1020px; border-radius:0 4px 4px 0; }
  .callout.second { border-left-color:#b45309; }
  .foot { margin-top:60px; padding-top:22px; border-top:1px solid #1e293b; color:#64748b; font-size:13px; max-width:940px; }
  code { background:#111a2e; padding:1px 5px; border-radius:3px; font-size:12px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Story covers: three approaches compared</h1>
  <p class="lede">
    Same three stories, three ways of giving them a cover image. The question this page exists to
    answer is whether feeding the copyrighted press photo to an image model buys anything over
    generating from the story's own text.
    <strong>Read the B column first</strong>: as the denoising strength rises, the photo's
    composition disappears, and once it has disappeared the result is the same picture as A, which
    never touched the photo. German case law (OLG D&#252;sseldorf, I-20 W 2/26) protects a photo's
    crop, perspective and lighting but not its motif, so only the high-strength end is defensible,
    and that is exactly the end where the photo stopped contributing.
  </p>

  <table>
    <tr><th>Approach</th><th>Input</th><th>Avg time</th><th>Cost</th><th>Copyright</th><th>AI Act label</th></tr>
    <tr>
      <td><strong>A</strong> text-to-image</td><td>story narrative only</td><td>${aAvg}s</td><td>$0 (local CPU)</td>
      <td>No reproduction question</td><td>Stylised, not a deepfake</td>
    </tr>
    <tr>
      <td><strong>B</strong> img2img</td><td>press photo + prompt</td><td>${bAvg}s</td><td>$0 (local CPU)</td>
      <td>Depends on strength &#8212; see badges</td><td>Stylised, not a deepfake</td>
    </tr>
    <tr>
      <td><strong>C</strong> data-driven</td><td>story data only</td><td>${cAvg}s</td><td>$0</td>
      <td>None</td><td>Not AI-generated at all</td>
    </tr>
  </table>

  ${faceSection}

  ${sections.join('')}

  <div class="foot">
    <p><strong>How to read the B badges.</strong> The number is the Hamming distance between a DCT
    perceptual hash of the source photo and of the output, out of ${PHASH_BITS} bits.
    ${
      unrelatedBaseline !== null
        ? `Measured against unrelated image pairs from this same set, the distance averages
           <strong>${unrelatedBaseline}</strong>, so that is what "no structural relationship left"
           looks like here.`
        : `Two unrelated images sit near ${Math.round(PHASH_BITS / 2)}.`
    }
    Measured range in this run: ${
      distances.length ? `${Math.min(...distances)}&#8211;${Math.max(...distances)}` : 'n/a'
    }.</p>
    <p><strong>What the badge does not say.</strong> A perceptual hash compares layout and tonal
    structure, not subject matter. The A and B renders of the same story land near the unrelated
    baseline against each other even when they clearly show the same scene, because their framing
    differs. So read the badge as "how much of the photo's composition survived", which is the
    copyright question, and judge whether the photo added anything to the <em>subject</em> by
    comparing the A and B columns by eye.</p>
    <p><strong>Model licences.</strong> SD-Turbo is published for research use only and could not
    ship on a public site. FLUX.2 klein 4B is Apache-2.0 and is the only model in this comparison
    that survives the site going public. The data-driven covers use no model at all.</p>
    <p><strong>Rendering.</strong> 768&#215;448 (OpenVINO compiles for one fixed shape and these
    models want multiples of 64). Generated locally with FastSD CPU on the OpenVINO backend, on an
    AMD Ryzen 5 3600 with AVX2 and no VNNI. Threads pinned to the 6 physical cores.</p>
    <p>Spike artefact &#8212; delete <code>storage/images/spike/</code> once a direction is picked.</p>
  </div>
</div>
</body>
</html>`

  const out = join(SPIKE_DIR, 'compare.html')
  writeFileSync(out, html)
  console.log(`Wrote ${out}`)
  console.log(`  ${stories.length} stories, ${okTimings.length} generated images, ${dataManifest.length} data covers`)
  console.log(`  view: https://newsar.codejungle.org/images/spike/compare.html`)
}

main()
