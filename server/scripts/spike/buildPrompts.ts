#!/usr/bin/env tsx
/**
 * Spike step 2: turn each story into image prompts.
 *
 * Two constraints drive the prompt shape, and both come from the legal position
 * (see the plan): the output must not reproduce a photo's protected execution
 * (crop/perspective/lighting), and it must not depict identifiable real people,
 * which is a personality-rights question (sec. 22 KUG) independent of copyright.
 *
 * So the prompt is built from the story's OWN narrative text, names of individuals
 * are deliberately dropped, and the style suffix plus negative prompt push hard
 * toward illustration rather than a plausible photograph. A stylised illustration
 * is also not a "deepfake" for EU AI Act Art. 50(4) purposes.
 *
 * Uses the project's provider-routed generateJSON(), so this is the same LLM path a
 * real pipeline would use. Falls back to a rule-based prompt if the LLM is unavailable.
 *
 * Usage: npx tsx server/scripts/spike/buildPrompts.ts [--force]
 */
import { config } from 'dotenv'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { generateJSON } from '../../utils/ollama'
import type { SpikeStory } from './pickStories'

config()

const SPIKE_DIR = join(process.cwd(), 'storage', 'images', 'spike')

/** Shared across every generated variant: push away from photography and from text artefacts. */
export const NEGATIVE_PROMPT =
  'photograph, photorealistic, realistic face, portrait, identifiable person, celebrity, ' +
  'text, letters, words, caption, watermark, logo, brand mark, signature, frame, border, collage'

export const STYLES: Record<string, { label: string; suffix: string }> = {
  a1: {
    label: 'Flat editorial vector',
    suffix:
      'flat editorial vector illustration, limited muted palette, bold geometric shapes, ' +
      'clean flat colour, generous negative space, newspaper op-ed artwork, no text',
  },
  a2: {
    label: 'Gouache / risograph',
    suffix:
      'muted gouache risograph editorial illustration, grainy printed texture, two-tone overprint, ' +
      'soft organic shapes, restrained earthy palette, magazine feature artwork, no text',
  },
}

interface SceneSpec {
  scene: string
  symbols: string[]
}

const SYSTEM_PROMPT = `You write short prompts for an illustration that will sit beside a news story as its cover image.

Hard rules:
- NEVER name or describe any identifiable real person. No faces, no portraits, no likenesses, no "a man who looks like...". Use roles, objects, places and symbols instead.
- Describe a SYMBOLIC or ARCHITECTURAL scene, not a reconstruction of what happened and not a photograph.
- No text, letters, numbers, flags with writing, logos or brand marks in the scene.
- Keep it concrete and visual: places, structures, objects, weather, light direction, composition.
- 25 words maximum for the scene.

Return JSON only: {"scene": "...", "symbols": ["...", "...", "..."]}`

function fallbackScene(story: SpikeStory): SceneSpec {
  // Rule-based: use the non-person entities as scene cues so the spike still runs
  // without an LLM. Deliberately drops every person entity.
  const usable = story.entities.filter((e) => e.type !== 'person').map((e) => e.name)
  const place = story.region || usable[0] || 'a civic setting'
  return {
    scene: `an empty symbolic civic scene representing ${usable.slice(0, 3).join(', ') || 'the news'} in ${place}, wide establishing view`,
    symbols: usable.slice(0, 3),
  }
}

async function sceneFor(story: SpikeStory): Promise<{ spec: SceneSpec; source: string }> {
  const personNames = story.entities.filter((e) => e.type === 'person').map((e) => e.name)
  const otherEntities = story.entities.filter((e) => e.type !== 'person')

  const prompt = `News story:
HEADLINE: ${story.headline}
SUMMARY: ${story.lede}
REGION: ${story.region || 'unspecified'}
KEY NON-PERSON ENTITIES: ${otherEntities.map((e) => `${e.name} (${e.type})`).join(', ') || 'none'}
${personNames.length ? `PEOPLE INVOLVED (must NOT appear or be named in the scene): ${personNames.join(', ')}` : ''}

Write the illustration scene.`

  try {
    const spec = await generateJSON<SceneSpec>(prompt, SYSTEM_PROMPT, {
      temperature: 0.4,
      maxTokens: 400,
    })
    if (spec?.scene) return { spec, source: 'llm' }
    throw new Error('empty scene')
  } catch (err) {
    console.warn(`  ! LLM scene failed (${err instanceof Error ? err.message : err}); using fallback`)
    return { spec: fallbackScene(story), source: 'fallback' }
  }
}

export interface StoryPrompts {
  storyId: number
  category: string
  headline: string
  scene: string
  symbols: string[]
  source: string
  variants: Record<string, { label: string; prompt: string }>
  negativePrompt: string
}

async function main() {
  const force = process.argv.includes('--force')
  const out = join(SPIKE_DIR, 'prompts.json')

  if (existsSync(out) && !force) {
    console.log(`${out} exists; pass --force to regenerate. Nothing to do.`)
    return
  }

  const stories: SpikeStory[] = JSON.parse(readFileSync(join(SPIKE_DIR, 'stories.json'), 'utf-8'))
  const all: StoryPrompts[] = []

  for (const story of stories) {
    console.log(`\n[${story.category}] ${story.headline.slice(0, 64)}`)
    const { spec, source } = await sceneFor(story)
    console.log(`  scene (${source}): ${spec.scene}`)

    const variants: StoryPrompts['variants'] = {}
    for (const [key, style] of Object.entries(STYLES)) {
      const symbolPart = spec.symbols?.length ? `, featuring ${spec.symbols.slice(0, 3).join(', ')}` : ''
      variants[key] = {
        label: style.label,
        prompt: `${spec.scene}${symbolPart}, ${style.suffix}`,
      }
      console.log(`  ${key}: ${variants[key].prompt.slice(0, 100)}...`)
    }

    all.push({
      storyId: story.id,
      category: story.category,
      headline: story.headline,
      scene: spec.scene,
      symbols: spec.symbols || [],
      source,
      variants,
      negativePrompt: NEGATIVE_PROMPT,
    })
  }

  writeFileSync(out, JSON.stringify(all, null, 2))
  console.log(`\nWrote prompts for ${all.length} stories -> ${out}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
