/**
 * Short benchmark: production Claude model vs. the local model served by Magnitude.
 *
 * Run with: npx tsx server/scripts/benchmarkLocalLlm.ts [articles=4] [out.json]
 *
 * Calls the real pipeline functions (extractEntities, analyzeContentBias), so prompts,
 * token limits and parsing match production. For the local runs only the HTTP request is
 * redirected, to Magnitude's Anthropic-compatible endpoint. Reads articles, writes nothing
 * to the database. Claude runs twice to show how much it disagrees with itself.
 * Claude calls run concurrently; local calls run one at a time so their timings are clean.
 * Local runs take minutes per article on CPU: articles already in out.json are reused.
 * BENCH_IDS=1,2,3 fixes the articles (to compare models); MAGNITUDE_MODEL picks the local model.
 * BENCH_REF=ref.json reuses the Claude runs stored there, so every local model is scored against the same reference.
 */
import { config } from 'dotenv'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

config()
// Fail instead of silently falling back to another provider
Object.assign(process.env, {
  FORCE_CLAUDE: 'true', FORCE_GEMINI: 'false', FORCE_OLLAMA: 'true', RUNPOD_ENABLED: 'false',
  OLLAMA_BASE_URL: 'http://127.0.0.1:9', OLLAMA_FALLBACK_URL: 'http://127.0.0.1:9',
})

const MAGNITUDE = process.env.MAGNITUDE_URL || 'http://127.0.0.1:10100/inference'
const N = parseInt(process.argv[2] || '4', 10)
const OUT = process.argv[3]

type Run = 'claude' | 'claude-repeat' | 'local'
interface Call { ms: number, input: number, output: number, stop: string, requests: number }

let localModel = ''
const context = new AsyncLocalStorage<{ run: Run, call: Call }>()

const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input)
  if (!url.includes('api.anthropic.com')) return realFetch(input, init)
  const { run, call } = context.getStore()!
  call.requests++
  let res: Response
  if (run === 'local') {
    const body = JSON.stringify({ ...JSON.parse(init.body), model: localModel })
    res = await realFetch(`${MAGNITUDE}/anthropic/v1/messages`, {
      method: 'POST', body, signal: init.signal,
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'local' },
    })
  } else {
    res = await realFetch(input, init)
  }
  const json: any = await res.clone().json().catch(() => null)
  if (json?.usage) {
    call.input = json.usage.input_tokens + (json.usage.cache_read_input_tokens || 0)
    call.output = json.usage.output_tokens
    call.stop = json.stop_reason
  }
  return res
}) as typeof fetch

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\(.*?\)/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()

function f1(a: string[], b: string[]) {
  const A = new Set(a.map(norm)), B = new Set(b.map(norm))
  const hit = [...A].filter(x => B.has(x)).length
  return A.size + B.size ? (2 * hit) / (A.size + B.size) : 1
}

async function main() {
  const { Pool } = await import('pg')
  const { extractEntities } = await import('../services/entityExtractor')
  const { analyzeContentBias } = await import('../services/biasClassifier')

  const models: any = await (await realFetch(`${MAGNITUDE}/v1/models`)).json()
  localModel = process.env.MAGNITUDE_MODEL || models.data.find((m: any) => /qwen4/i.test(m.id))?.id
  if (!localModel) throw new Error('No Qwen4 model in Magnitude; set MAGNITUDE_MODEL')

  // One article per outlet, spread evenly over the left-right scale. Stable for a given day.
  const ids = (process.env.BENCH_IDS || '').split(',').filter(Boolean).map(Number)
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const { rows } = ids.length ? await pool.query(`
    SELECT a.id, a.title, a.full_content AS text, f.name AS outlet, f.known_bias AS bias
    FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id = ANY($1) ORDER BY f.known_bias, f.name`, [ids])
  : await pool.query(`
    SELECT * FROM (
      SELECT DISTINCT ON (f.name) a.id, a.title, a.full_content AS text, f.name AS outlet, f.known_bias AS bias
      FROM articles a JOIN feeds f ON f.id = a.feed_id
      JOIN classifications c ON c.article_id = a.id
      WHERE a.published_at > now() - interval '7 days' AND NOT a.excluded AND c.language = 'en'
        AND f.known_bias IS NOT NULL AND f.lean_applicable AND length(a.full_content) > 1500
        AND a.title ~* '(trump|congress|senate|republican|democrat|minister|election|immigra|parliament)'
      ORDER BY f.name, md5(a.id::text)
    ) s ORDER BY bias, outlet`)
  await pool.end()
  const n = Math.min(N, rows.length)
  const sample = Array.from({ length: n }, (_, i) => rows[n === 1 ? 0 : Math.round(i * (rows.length - 1) / (n - 1))])
  console.log(`${n} articles from ${rows.length} eligible outlets\nlocal: ${localModel}\n`)

  // Warm up, so model load is not counted
  await realFetch(`${MAGNITUDE}/anthropic/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'local' },
    body: JSON.stringify({ model: localModel, max_tokens: 5, messages: [{ role: 'user', content: 'Hi' }] }),
  })

  const timed = async <T>(run: Run, fn: () => Promise<T>) => {
    const call: Call = { ms: 0, input: 0, output: 0, stop: 'error', requests: 0 }
    const t = performance.now()
    const value = await context.run({ run, call }, fn)
    call.ms = performance.now() - t
    return { value, call }
  }

  const runs: Run[] = ['claude', 'claude-repeat', 'local']
  const evaluate = async (a: any, run: Run) => {
    const ent = await timed(run, () => extractEntities(a.title, a.text))
    const bias = await timed(run, () => analyzeContentBias(a.title, a.text, true, 'en'))
    const seen = norm(`${a.title} ${a.text.substring(0, 2500)}`)
    return {
      entOk: ent.value.success, entities: ent.value.entities, entCall: ent.call,
      notInText: ent.value.entities.map(e => e.name).filter(x => !seen.includes(norm(x))),
      biasOk: !bias.value.reasoning?.startsWith('Ollama analysis failed'), bias: bias.value, biasCall: bias.call,
    }
  }

  // The services log every call; keep only this script's output
  const say = console.log
  const table_ = console.table
  console.log = console.warn = console.error = () => {}

  const cached: any[] = OUT && existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : []
  const fresh = sample.filter(a => !cached.some(c => c.id === a.id))
  const ref: any[] = process.env.BENCH_REF && existsSync(process.env.BENCH_REF) ? JSON.parse(readFileSync(process.env.BENCH_REF, 'utf8')) : []
  const reuse = (id: number) => ref.find(r => r.id === id)?.runs
  const claude = new Map(fresh.map(a => [a.id, reuse(a.id)
    ? Promise.resolve([reuse(a.id).claude, reuse(a.id)['claude-repeat']])
    : Promise.all([evaluate(a, 'claude'), evaluate(a, 'claude-repeat')])]))
  const results: any[] = cached.filter(c => sample.some(a => a.id === c.id))
  for (const a of fresh) {
    const local = await evaluate(a, 'local')
    const [first, repeat] = await claude.get(a.id)!
    const r: any = { id: a.id, outlet: a.outlet, title: a.title, outletBias: a.bias, runs: { claude: first, 'claude-repeat': repeat, local } }
    results.push(r)
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2))
  }
  for (const r of results) {
    const f = (x: any) => x.biasOk ? x.bias.bias.toFixed(2) : 'FAIL'
    say(`${r.outlet} (${r.outletBias}) bias ${runs.map(k => `${k}=${f(r.runs[k])}`).join(' ')}`
      + ` | entity F1 local/claude ${f1(r.runs.local.entities.map((e: any) => e.name), r.runs.claude.entities.map((e: any) => e.name)).toFixed(2)}`
      + ` | local ${((r.runs.local.entCall.ms + r.runs.local.biasCall.ms) / 1000).toFixed(0)}s`)
  }

  const table: Record<string, any> = {}
  for (const run of runs) {
    const rs = results.map(r => ({ ...r.runs[run], ref: r.runs.claude, outletBias: r.outletBias }))
    const calls: Call[] = rs.flatMap(r => [r.entCall, r.biasCall])
    const okE = rs.filter(r => r.entOk && r.ref.entOk), okB = rs.filter(r => r.biasOk)
    const total = rs.reduce((s, r) => s + r.entities.length, 0)
    table[run] = {
      'valid entities': `${rs.filter(r => r.entOk).length}/${n}`,
      'valid bias': `${okB.length}/${n}`,
      'entity F1 vs claude': mean(okE.map(r => f1(r.entities.map((e: any) => e.name), r.ref.entities.map((e: any) => e.name)))).toFixed(2),
      'names not verbatim': `${rs.reduce((s, r) => s + r.notInText.length, 0)}/${total}`,
      'bias diff vs claude': mean(okB.filter(r => r.ref.biasOk).map(r => Math.abs(r.bias.bias - r.ref.bias.bias))).toFixed(2),
      'bias diff vs outlet': mean(okB.map(r => Math.abs(r.bias.bias - r.outletBias))).toFixed(2),
      'mean bias': mean(okB.map(r => r.bias.bias)).toFixed(2),
      's/entities': (mean(rs.map(r => r.entCall.ms)) / 1000).toFixed(1),
      's/bias': (mean(rs.map(r => r.biasCall.ms)) / 1000).toFixed(1),
      'tokens in/out': `${calls.reduce((s, c) => s + c.input, 0)}/${calls.reduce((s, c) => s + c.output, 0)}`,
      'retries': calls.reduce((s, c) => s + Math.max(0, c.requests - 1), 0),
    }
  }
  // One row per metric
  const metrics = Object.keys(table.local)
  say()
  console.log = say
  table_(Object.fromEntries(metrics.map(m => [m, Object.fromEntries(runs.map(r => [r, table[r][m]]))])))
}

main().then(() => process.exit(0), (e) => { process.stderr.write(`${e?.stack || e}\n`); process.exit(1) })
