#!/usr/bin/env python3
"""
Batch driver for FastSD CPU (OpenVINO backend).

Why this exists: FastSD's one-shot CLI generates an image and then throws it away --
src/app.py calls context.generate_text_to_image() but never context.save_images().
Its REST API does return the image, but start_web_server() binds 0.0.0.0, which we do
not want on this host. So we import FastSD's own modules and drive them directly.

The other reason: loading a model into OpenVINO costs ~55s, while a 512x512 SD-Turbo
step costs ~2.4s. One process per image would be ~95% model loading, so this driver
runs every job in a single process and groups jobs by model to load each one once.

Usage:  python3 fastsd_driver.py <jobs.json>

jobs.json: {"outdir": "...", "fastsd_root": "/opt/fastsdcpu", "jobs": [ {...}, ... ]}
Each job: id, model, task ("text_to_image"|"image_to_image"|"edit_image"), prompt,
          negative_prompt, steps, guidance, width, height, seed,
          init_image (abs path, for img2img), strength
Writes <outdir>/<id>.png per job and <outdir>/timings.json for all of them.
"""
import json
import os
import sys
import time
from pathlib import Path

jobs_file = sys.argv[1]
spec = json.loads(Path(jobs_file).read_text())
outdir = Path(spec["outdir"])
outdir.mkdir(parents=True, exist_ok=True)
fastsd_root = spec.get("fastsd_root", "/opt/fastsdcpu")

# FastSD's modules import each other flatly (`from state import ...`), so its src/
# directory has to be on sys.path and it expects to run from its own root.
sys.path.insert(0, os.path.join(fastsd_root, "src"))
os.chdir(fastsd_root)

from PIL import Image  # noqa: E402
from state import get_settings  # noqa: E402
from context import Context  # noqa: E402
from models.interface_types import InterfaceType  # noqa: E402

app_settings = get_settings()
context = Context(InterfaceType.CLI)

# Group by model, then task, then output shape: each model load costs ~55s and each
# reshape recompiles the graph, so both should happen as few times as possible.
jobs = sorted(
    spec["jobs"],
    key=lambda j: (
        j["model"],
        j.get("task", "text_to_image"),
        j.get("width", 512),
        j.get("height", 512),
    ),
)

results = []
prev_model = None
prev_task = None
prev_shape = None

for idx, job in enumerate(jobs, 1):
    jid = job["id"]
    task = job.get("task", "text_to_image")
    model = job["model"]
    out_path = outdir / f"{jid}.png"

    print(f"\n=== [{idx}/{len(jobs)}] {jid}  model={model}  task={task} ===", flush=True)

    s = app_settings.settings.lcm_diffusion_setting
    s.use_openvino = True
    s.openvino_lcm_model_id = model
    s.diffusion_task = task
    s.prompt = job.get("prompt", "")
    s.negative_prompt = job.get("negative_prompt", "")
    s.inference_steps = int(job.get("steps", 1))
    s.guidance_scale = float(job.get("guidance", 1.0))
    s.image_width = int(job.get("width", 512))
    s.image_height = int(job.get("height", 512))
    s.seed = int(job.get("seed", 42))
    s.use_seed = True
    s.use_tiny_auto_encoder = bool(job.get("tiny_vae", False))
    s.use_safety_checker = False
    s.number_of_images = 1
    s.strength = float(job.get("strength", 0.6))

    if task in ("image_to_image", "edit_image"):
        init_path = job["init_image"]
        s.init_image = Image.open(init_path).convert("RGB")
    else:
        s.init_image = None

    # Switching model or task has to rebuild the OpenVINO pipeline.
    s.rebuild_pipeline = (model != prev_model) or (task != prev_task)

    # OpenVINO compiles the model for one fixed input shape. Asking for different
    # dimensions without reshape=True fails inside infer_request.cpp, so reshape
    # whenever the size changes (it recompiles, which costs ~30-60s once per shape).
    shape = (s.image_width, s.image_height)
    reshape = shape != prev_shape

    t0 = time.perf_counter()
    try:
        images = context.generate_text_to_image(
            settings=app_settings.settings,
            reshape=reshape,
            device="cpu",
            save_config=False,
        )
    except Exception as exc:  # keep going so one bad job cannot lose the batch
        print(f"!!! {jid} raised: {exc}", flush=True)
        images = None
    elapsed = time.perf_counter() - t0

    ok = bool(images)
    if ok:
        images[0].save(out_path)
        print(f"--> saved {out_path} in {elapsed:.1f}s", flush=True)
    else:
        print(f"--> FAILED {jid} after {elapsed:.1f}s: {context.error}", flush=True)

    results.append({
        "id": jid,
        "model": model,
        "task": task,
        "ok": ok,
        "seconds": round(elapsed, 2),
        "file": f"{jid}.png" if ok else None,
        "error": None if ok else str(context.error),
        "prompt": job.get("prompt", ""),
        "negative_prompt": job.get("negative_prompt", ""),
        "strength": job.get("strength") if task != "text_to_image" else None,
        "steps": int(job.get("steps", 1)),
        "init_image": job.get("init_image"),
        "variant": job.get("variant"),
        "story_id": job.get("story_id"),
        "width": s.image_width,
        "height": s.image_height,
        "model_reloaded": bool(s.rebuild_pipeline),
        "reshaped": bool(reshape),
    })

    prev_model, prev_task = model, task
    if ok:
        prev_shape = shape

# Merge into any existing timings rather than overwriting: a run for one model must
# not erase the measurements of a model that ran earlier.
timings_file = outdir / "timings.json"
merged = {}
if timings_file.exists():
    try:
        for row in json.loads(timings_file.read_text()):
            merged[row["id"]] = row
    except Exception as exc:
        print(f"(could not read existing timings, starting fresh: {exc})")
for row in results:
    merged[row["id"]] = row
timings_file.write_text(json.dumps(list(merged.values()), indent=2))

done = sum(1 for r in results if r["ok"])
print(f"\n=== {done}/{len(results)} images generated; timings -> {outdir / 'timings.json'} ===")
sys.exit(0 if done == len(results) else 1)
