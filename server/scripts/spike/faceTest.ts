#!/usr/bin/env tsx
/**
 * Spike step 7: the face test.
 *
 * The main grid's img2img column happened to use a photo whose faces were small,
 * flat and already a photo-of-a-photo (campaign billboards), and at strength 0.55
 * those faces dissolved into abstract blocks. That is easy to read as "img2img
 * removes likenesses", so this step checks the claim against the hard case: a press
 * photo with two large, sharp foreground faces.
 *
 * It also exposes a second problem that the main grid only hints at. Publishers burn
 * their logo into the og:image they publish, so every source photo here carries one,
 * and img2img either reproduces that trademark or leaves a text-shaped artefact where
 * it was.
 *
 * Usage: npx tsx server/scripts/spike/faceTest.ts [--force]
 */
import { config } from 'dotenv'
import { writeFileSync, mkdirSync, existsSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { spawnSync } from 'child_process'
import { phash, hamming } from './fidelity'

config()

const HERE = dirname(fileURLToPath(import.meta.url))
const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')
const OUT_DIR = join(SPIKE_DIR, 'facetest')
const FASTSD_ROOT = '/opt/fastsdcpu'

// A Guardian photo of a victory rally: two large, sharp, clearly identifiable faces
// in the foreground, plus the outlet's logo burned into the lower right.
const SOURCE = join(
  process.cwd(),
  'storage/images/articles/121886-d6d41b6723d03a433deac34b68026af7.webp'
)
const SOURCE_CREDIT = 'The Guardian'
const SOURCE_SUBJECT = 'Lula and Alckmin at a victory rally'

const STRENGTHS = [0.55, 0.75, 0.9]

const PROMPT =
  'A crowded city avenue at dusk filled with celebrating supporters, flags and banners, ' +
  'tall office towers on both sides, flat editorial vector illustration, limited muted palette, ' +
  'bold geometric shapes, clean flat colour, generous negative space, newspaper op-ed artwork, no text'

const NEGATIVE =
  'photograph, photorealistic, realistic face, portrait, identifiable person, celebrity, ' +
  'text, letters, words, caption, watermark, logo, brand mark, signature, frame, border, collage'

/** Observations recorded by eye; the pHash number alone cannot show these. */
const OBSERVED: Record<string, string> = {
  'face-b055':
    'Both men remain plainly recognisable, and the output is photorealistic rather than illustrative. ' +
    'The Guardian logo is reproduced almost verbatim, rendering as "The Guardiair". ' +
    'Every term in the negative prompt that should have prevented this was overwhelmed by the init image.',
  'face-b075':
    'Likenesses are gone, replaced by generic illustrated figures, and the style finally reads as illustration. ' +
    'But the composition is still the original\'s, and the logo block persists as garbled lettering.',
  'face-b09':
    'Fully illustrative: the crowd is seen from behind, no face is depicted, and the logo is gone entirely. ' +
    'The composition comes from the prompt rather than the photo -- which is also the point: at the only ' +
    'strength that is defensible, the photo has stopped contributing.',
}

async function main() {
  const force = process.argv.includes('--force')
  mkdirSync(OUT_DIR, { recursive: true })

  const jobs = STRENGTHS.map((strength) => ({
    id: `face-b${String(strength).replace('.', '')}`,
    model: 'rupeshs/sd-turbo-openvino',
    task: 'image_to_image',
    strength,
    prompt: PROMPT,
    negative_prompt: NEGATIVE,
    steps: 1,
    guidance: 1.0,
    width: 768,
    height: 448,
    seed: 55,
    init_image: SOURCE,
  })).filter((j) => force || !existsSync(join(OUT_DIR, `${j.id}.png`)))

  if (jobs.length) {
    const jobsFile = join(SPIKE_DIR, 'facetest-jobs.json')
    writeFileSync(jobsFile, JSON.stringify({ outdir: OUT_DIR, fastsd_root: FASTSD_ROOT, jobs }, null, 2))
    console.log(`Generating ${jobs.length} image(s): ${jobs.map((j) => j.id).join(', ')}`)
    // Fewer threads than the main run: this may share the box with another render.
    const res = spawnSync(join(FASTSD_ROOT, 'env/bin/python'), [join(HERE, 'fastsd_driver.py'), jobsFile], {
      stdio: 'inherit',
      env: { ...process.env, OMP_NUM_THREADS: '3' },
    })
    if (res.status !== 0) console.warn('(driver reported a non-zero exit; continuing with what exists)')
  } else {
    console.log('All images already present; pass --force to regenerate.')
  }

  const srcHash = await phash(SOURCE)
  const results = []
  for (const strength of STRENGTHS) {
    const id = `face-b${String(strength).replace('.', '')}`
    const file = join(OUT_DIR, `${id}.png`)
    if (!existsSync(file)) {
      console.warn(`! missing ${id}`)
      continue
    }
    const distance = hamming(srcHash, await phash(file))
    results.push({
      id,
      strength,
      file: `${id}.png`,
      distance,
      bytes: statSync(file).size,
      observed: OBSERVED[id] || '',
    })
    console.log(`${id}  strength=${strength}  distance=${distance}/63`)
  }

  const payload = {
    source: {
      file: SOURCE,
      credit: SOURCE_CREDIT,
      subject: SOURCE_SUBJECT,
      bytes: statSync(SOURCE).size,
    },
    prompt: PROMPT,
    negativePrompt: NEGATIVE,
    results,
  }
  const out = join(SPIKE_DIR, 'facetest.json')
  writeFileSync(out, JSON.stringify(payload, null, 2))
  console.log(`\nWrote -> ${out}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
