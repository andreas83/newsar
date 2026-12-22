#!/usr/bin/env tsx
/**
 * Spike step 3: build the generation matrix and hand it to the FastSD driver.
 *
 * Approach A (text to image): the story's own narrative, no copyrighted input.
 * Approach B (image to image): the stored press photo as init image, swept across
 *   denoising strengths so the comparison shows where the photo's composition stops
 *   surviving -- that is the crop/perspective/lighting line the Dusseldorf decision
 *   turns on.
 *
 * Everything runs in ONE driver process: an OpenVINO model load costs ~55s while a
 * 768x448 SD-Turbo step costs ~3s, so per-image processes would be almost all loading.
 *
 * Usage: npx tsx server/scripts/spike/generate.ts [--models sdturbo,flux2klein]
 */
import { config } from 'dotenv'
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { spawnSync } from 'child_process'
import type { SpikeStory } from './pickStories'
import type { StoryPrompts } from './buildPrompts'

config()

const HERE = dirname(fileURLToPath(import.meta.url))
const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')
const GEN_DIR = join(SPIKE_DIR, 'gen')
const FASTSD_ROOT = '/opt/fastsdcpu'
const FASTSD_PYTHON = join(FASTSD_ROOT, 'env', 'bin', 'python')

// OpenVINO compiles for a fixed shape and these models want multiples of 64.
// 768x448 is the closest usable cover aspect (~16:9.3).
const WIDTH = 768
const HEIGHT = 448

/** Strength sweep for img2img: how much of the press photo is allowed to survive. */
const STRENGTHS = [0.55, 0.75, 0.9]

interface ModelSpec {
  key: string
  id: string
  label: string
  licence: string
  commercial: boolean
  steps: number
  guidance: number
  /** Which text-to-image style variants to render for this model. */
  textVariants: string[]
  /** Strengths to sweep; empty disables img2img for this model. */
  strengths: number[]
  /** FLUX-family models do instruction-based editing rather than a strength sweep. */
  img2imgTask: 'image_to_image' | 'edit_image'
  /**
   * FLUX Klein in OpenVINO mode raises on a non-empty negative prompt (the few-step
   * distilled models run without classifier-free guidance), so it has to be omitted.
   */
  supportsNegativePrompt: boolean
}

const MODELS: Record<string, ModelSpec> = {
  sdturbo: {
    key: 'sdturbo',
    id: 'rupeshs/sd-turbo-openvino',
    label: 'SD-Turbo (OpenVINO)',
    licence: 'Stability research licence',
    commercial: false,
    steps: 1,
    guidance: 1.0,
    textVariants: ['a1', 'a2'],
    strengths: STRENGTHS,
    img2imgTask: 'image_to_image',
    supportsNegativePrompt: true,
  },
  flux2klein: {
    key: 'flux2klein',
    id: 'rupeshs/flux2-klein-4b-int4-ov',
    label: 'FLUX.2 klein 4B (OpenVINO int4)',
    licence: 'Apache-2.0',
    commercial: true,
    steps: 4,
    guidance: 1.0,
    // Much slower per image, so only the primary style and the middle strength.
    textVariants: ['a1'],
    strengths: [0.75],
    img2imgTask: 'edit_image',
    supportsNegativePrompt: false,
  },
}

function main() {
  const modelArg = process.argv.find((a) => a.startsWith('--models'))
  const requested = modelArg
    ? (modelArg.includes('=') ? modelArg.split('=')[1] : process.argv[process.argv.indexOf(modelArg) + 1]).split(',')
    : ['sdturbo']

  const specs = requested.map((k) => {
    const m = MODELS[k.trim()]
    if (!m) throw new Error(`unknown model key "${k}" (have: ${Object.keys(MODELS).join(', ')})`)
    return m
  })

  const stories: SpikeStory[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'stories.json'), 'utf-8'))
  const prompts: StoryPrompts[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'prompts.json'), 'utf-8'))
  const promptById = new Map(prompts.map((p) => [p.storyId, p]))

  mkdirSync(GEN_DIR, { recursive: true })

  const jobs: any[] = []

  for (const story of stories) {
    const p = promptById.get(story.id)
    if (!p) throw new Error(`no prompts for story ${story.id}`)

    for (const spec of specs) {
      // Approach A: text to image, nothing copyrighted goes in.
      for (const v of spec.textVariants) {
        const variant = p.variants[v]
        if (!variant) continue
        jobs.push({
          id: `s${story.id}-${v}-${spec.key}`,
          story_id: story.id,
          variant: `A:${v}`,
          model: spec.id,
          task: 'text_to_image',
          prompt: variant.prompt,
          negative_prompt: spec.supportsNegativePrompt ? p.negativePrompt : '',
          steps: spec.steps,
          guidance: spec.guidance,
          width: WIDTH,
          height: HEIGHT,
          seed: 1000 + (story.id % 1000),
        })
      }

      // Approach B: image to image from the press photo.
      if (!story.sourcePhoto) {
        console.warn(`! story ${story.id} has no source photo; skipping img2img`)
        continue
      }
      for (const strength of spec.strengths) {
        const tag = String(strength).replace('.', '')
        jobs.push({
          id: `s${story.id}-b${tag}-${spec.key}`,
          story_id: story.id,
          variant: `B:${strength}`,
          model: spec.id,
          task: spec.img2imgTask,
          // Same style target as A1, so A and B differ only in whether a photo went in.
          prompt:
            spec.img2imgTask === 'edit_image'
              ? `Redraw this entire scene as a ${p.variants.a1.label.toLowerCase()} illustration: flat shapes, limited muted palette, no photographic detail, no text or logos`
              : p.variants.a1.prompt,
          negative_prompt: spec.supportsNegativePrompt ? p.negativePrompt : '',
          steps: spec.steps,
          guidance: spec.guidance,
          width: WIDTH,
          height: HEIGHT,
          seed: 1000 + (story.id % 1000),
          init_image: story.sourcePhoto.filePath,
          strength,
        })
      }
    }
  }

  const jobsFile = join(SPIKE_DIR, 'jobs.json')
  writeFileSync(jobsFile, JSON.stringify({ outdir: GEN_DIR, fastsd_root: FASTSD_ROOT, jobs }, null, 2))
  console.log(`Built ${jobs.length} jobs for ${specs.map((s) => s.key).join(', ')} -> ${jobsFile}`)
  console.log(`Output ${WIDTH}x${HEIGHT} -> ${GEN_DIR}\n`)

  // OMP_NUM_THREADS pinned to the 6 physical cores: this box also runs the Nuxt app,
  // both PM2 workers and a dense cron schedule.
  const res = spawnSync(FASTSD_PYTHON, [join(HERE, 'fastsd_driver.py'), jobsFile], {
    stdio: 'inherit',
    env: { ...process.env, OMP_NUM_THREADS: '6' },
  })
  process.exit(res.status ?? 1)
}

main()
