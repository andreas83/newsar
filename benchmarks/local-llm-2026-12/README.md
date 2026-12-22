# Local LLMs vs. Claude Haiku 5.5 — December 2026

A short test of whether a local model, run with Magnitude (local inference) on
this server (Ryzen 5 3600, 6 cores, no GPU, 30 GB memory cap for Magnitude), could stand
in for Claude Haiku 5.5 on two pipeline tasks: entity extraction and content bias.

## Method

`server/scripts/benchmarkLocalLlm.ts` calls the production functions `extractEntities()`
and `analyzeContentBias()`, so prompts, token limits and parsing are the same as in
production. For a local run, only the HTTP request is sent elsewhere, to Magnitude's
Anthropic-compatible endpoint. Thinking is off for every model.

- **Articles:** 4, one each from ProPublica (-0.4), The Guardian (-0.4), BBC (0) and Fox News (+0.5).
  IDs 135823, 135563, 135523, 135284.
- **Reference:** Haiku ran twice on each article. The first run is the reference; the second
  shows how much Haiku disagrees with itself. Every local model is scored against the same
  Haiku run (`BENCH_REF`).
- **Entity F1:** overlap of entity names with the Haiku reference, after normalising case,
  accents and parenthesised aliases.
- **Bias diff:** mean absolute difference of the -1..+1 bias score.

```bash
BENCH_IDS=135823,135563,135523,135284 BENCH_REF=ref.json MAGNITUDE_MODEL=<model id> \
  npx tsx server/scripts/benchmarkLocalLlm.ts 4 out.json
```

## Results (2026-12-22)

| Model | Entity F1 vs Haiku | Bias diff vs Haiku | Bias diff vs outlet rating | Seconds per article | File |
|---|---|---|---|---|---|
| Haiku 5.5, 2nd run | 0.77 | 0.00 | 0.07 | ~6 | in each file (`claude-repeat`) |
| **Qwen4 35B-A3B** (UD-Q4_K_S, 35 GB) | **0.80** | **0.09** | **0.04** | ~224 | `qwen4.json` |
| DeepSeek-V4-Pro-distilled Qwen3.5 9B (Q4_K_M) | 0.67 | 0.20 | 0.27 | ~293 | `deepseek-distill.json` |
| Kimi-k3-distilled Qwen3.5 9B (Q4_K_M) | 0.59 | 0.15 | 0.23 | ~275 | `kimi-distill.json` |

Every run returned valid JSON for every call, except one Haiku bias call on the repeat run,
which failed. In production that call would have fallen back to Gemini without any error.

Not tested:
- **Mistral 5 Nano 95B:** even the 2-bit build needs 29 GB, more than fits in Magnitude's
  30 GB cap. Magnitude estimates ~1 token/s for it on this CPU.
- **Real Kimi K3 and DeepSeek V4.1:** 220 GB or more. The "Kimi" and "DeepSeek" rows above
  are Qwen3.5 9B models fine-tuned on those models' outputs.

## Findings

- **Qwen4 35B-A3B is the only local model close to Haiku.** It agreed with Haiku's entities
  as closely as Haiku agrees with itself, and its bias scores were the closest to the
  outlet ratings.
- **The two 9B distills were weaker and also slower.** All 9B parameters work on every
  token, while Qwen4 activates only about 3B. Visible errors: "Bradt Cooper", short names
  ("Modi") against the prompt's naming rule, duplicate "Trump" entries.
- **Speed rules local models out as a replacement.** On this CPU Qwen4 reads the prompt at
  ~18 tokens/s and writes ~7 tokens/s, about 3.5 minutes per article. That is ~420 articles
  a day running nonstop, for two of the pipeline's LLM steps. Haiku costs about $0.84 per
  1,000 articles for these two steps.
- Qwen4 is the candidate for a local last-resort fallback instead of `llama3.2:3b`. It was
  deleted after the test to free disk space. Its Magnitude model ID was
  `hf:unsloth/Qwen4-35B-A3B-GGUF/UD-Q4_K_S/Qwen4-35B-A3B-UD-Q4_K_S-00001-of-00002.gguf`.

Caveat: 4 articles is a small sample. Treat the quality numbers as a first impression, not a ranking.
