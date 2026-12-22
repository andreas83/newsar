#!/usr/bin/env tsx
/**
 * Spike step 4: measure how much of the source photo survived in each img2img output.
 *
 * This turns the OLG Duesseldorf test into a number. The court's line is whether the
 * "praegende gestalterische Elemente" of the photo -- its crop, perspective and
 * lighting -- were carried over. A perceptual hash is a reasonable proxy: it encodes
 * coarse structure and tonal layout, which is exactly that, while ignoring fine
 * detail and colour. Low Hamming distance = the photo's composition survived.
 *
 * Uses a DCT perceptual hash built on sharp, which is already a project dependency.
 *
 * Usage: npx tsx server/scripts/spike/fidelity.ts
 */
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import sharp from 'sharp'

const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')
const GEN_DIR = join(SPIKE_DIR, 'gen')

const SIZE = 32 // DCT input size
const HASH = 8 // top-left DCT block kept

/** 1-D DCT-II coefficients, precomputed once. */
const COS = (() => {
  const t: number[][] = []
  for (let u = 0; u < SIZE; u++) {
    t[u] = []
    for (let x = 0; x < SIZE; x++) {
      t[u][x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * SIZE))
    }
  }
  return t
})()

function dct2d(pixels: number[][]): number[][] {
  // Separable: rows then columns.
  const rows: number[][] = []
  for (let y = 0; y < SIZE; y++) {
    rows[y] = []
    for (let u = 0; u < SIZE; u++) {
      let sum = 0
      for (let x = 0; x < SIZE; x++) sum += pixels[y][x] * COS[u][x]
      rows[y][u] = sum
    }
  }
  const out: number[][] = []
  for (let v = 0; v < SIZE; v++) {
    out[v] = []
    for (let u = 0; u < SIZE; u++) {
      let sum = 0
      for (let y = 0; y < SIZE; y++) sum += rows[y][u] * COS[v][y]
      out[v][u] = sum
    }
  }
  return out
}

export async function phash(file: string): Promise<string> {
  // Ignoring aspect ratio is deliberate: it normalises a 1200x630 press photo and a
  // 768x448 render onto the same grid so their structure can be compared.
  const buf = await sharp(file)
    .greyscale()
    .resize(SIZE, SIZE, { fit: 'fill' })
    .raw()
    .toBuffer()

  const px: number[][] = []
  for (let y = 0; y < SIZE; y++) {
    px[y] = []
    for (let x = 0; x < SIZE; x++) px[y][x] = buf[y * SIZE + x]
  }

  const d = dct2d(px)
  const vals: number[] = []
  for (let v = 0; v < HASH; v++) {
    for (let u = 0; u < HASH; u++) {
      if (v === 0 && u === 0) continue // drop DC: it is just overall brightness
      vals.push(d[v][u])
    }
  }
  const sorted = [...vals].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]

  return vals.map((v) => (v > median ? '1' : '0')).join('')
}

export function hamming(a: string, b: string): number {
  let n = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) n++
  return n
}

async function main() {
  const timings = JSON.parse(readFileSync(join(GEN_DIR, 'timings.json'), 'utf-8'))
  const results: Record<string, { distance: number; bits: number; initImage: string }> = {}

  const cache = new Map<string, string>()
  const hashOf = async (f: string) => {
    if (!cache.has(f)) cache.set(f, await phash(f))
    return cache.get(f)!
  }

  for (const t of timings) {
    if (!t.ok || !t.init_image) continue
    const outFile = join(GEN_DIR, t.file)
    if (!existsSync(outFile) || !existsSync(t.init_image)) continue

    const [srcHash, outHash] = await Promise.all([hashOf(t.init_image), hashOf(outFile)])
    const distance = hamming(srcHash, outHash)
    results[t.id] = { distance, bits: srcHash.length, initImage: t.init_image }
    console.log(
      `${t.id.padEnd(34)} strength=${String(t.strength).padEnd(5)} distance=${String(distance).padStart(2)}/${srcHash.length}`
    )
  }

  // Empirical baseline: measure each output against a DIFFERENT story's source photo.
  // Without this the distances have no scale -- this is what "no relationship" looks
  // like for these particular images, rather than the theoretical ~bits/2.
  const sources = [...new Set(timings.filter((t: any) => t.init_image).map((t: any) => t.init_image))]
  const crossDistances: number[] = []
  for (const t of timings) {
    if (!t.ok || !t.init_image) continue
    const outFile = join(GEN_DIR, t.file)
    if (!existsSync(outFile)) continue
    for (const src of sources) {
      if (src === t.init_image) continue
      crossDistances.push(hamming(await hashOf(src as string), await hashOf(outFile)))
    }
  }
  const baseline = crossDistances.length
    ? +(crossDistances.reduce((a, b) => a + b, 0) / crossDistances.length).toFixed(1)
    : null

  // The spike's actual question: once the strength is high enough to be defensible,
  // is the img2img result still different from the text-only one? Compare each story's
  // highest-strength img2img against its A1 text-to-image render, same model and seed.
  const convergence: Record<string, any> = {}
  const storyIds = [...new Set(timings.filter((t: any) => t.ok).map((t: any) => t.story_id))]
  for (const sid of storyIds) {
    const mine = timings.filter((t: any) => t.ok && t.story_id === sid)
    const a1 = mine.find((t: any) => t.variant === 'A:a1')
    const bs = mine.filter((t: any) => t.strength).sort((x: any, y: any) => y.strength - x.strength)
    if (!a1 || !bs.length) continue
    const a1Hash = await hashOf(join(GEN_DIR, a1.file))
    convergence[`story-${sid}`] = {}
    for (const b of bs) {
      const d = hamming(a1Hash, await hashOf(join(GEN_DIR, b.file)))
      convergence[`story-${sid}`][`strength-${b.strength}`] = d
    }
    console.log(
      `story ${sid}: A1 vs img2img ->`,
      Object.entries(convergence[`story-${sid}`])
        .map(([k, v]) => `${k.replace('strength-', 's')}=${v}`)
        .join(' ')
    )
  }

  const out = join(SPIKE_DIR, 'fidelity.json')
  writeFileSync(
    out,
    JSON.stringify(
      {
        measurements: results,
        unrelatedBaseline: baseline,
        crossPairs: crossDistances.length,
        convergenceToTextOnly: convergence,
      },
      null,
      2
    )
  )
  console.log(`\nWrote ${Object.keys(results).length} measurements -> ${out}`)
  console.log(`Unrelated baseline (${crossDistances.length} cross pairs): ${baseline}`)
  console.log('Higher distance = less of the source photo survived.')
}

// Only run when invoked directly, so phash/hamming stay importable.
if (process.argv[1] && process.argv[1].endsWith('fidelity.ts')) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
