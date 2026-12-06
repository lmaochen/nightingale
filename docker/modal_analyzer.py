"""Remote GPU analyzer for Nightingale, hosted on Modal (https://modal.com).

Runs the same analysis pipeline as the bundled analyzer on a rented GPU that
only bills while songs are being analyzed. Nightingale uploads a song, polls
for progress and downloads the stems and transcript into its cache.

Deploy from a checkout of this repository:

    modal secret create nightingale-analyzer NIGHTINGALE_ANALYZER_TOKEN=<long random token>
    modal deploy docker/modal_analyzer.py

Then point Nightingale at the URL `modal deploy` prints:

    NIGHTINGALE_REMOTE_ANALYZER_URL=https://<workspace>--nightingale-analyzer-web.modal.run
    NIGHTINGALE_REMOTE_ANALYZER_TOKEN=<the same token>

A light web container takes the uploads and hands each song to its own GPU
container, so up to MAX_GPU_CONTAINERS songs are analyzed at once.

Song audio leaves your machine while it is analyzed. Jobs live on the web
container's own disk and are deleted when Nightingale has fetched the results,
after an hour, or when the container stops.

HTTP API (every request needs `Authorization: Bearer <token>`):
    POST   /jobs                      JSON settings  -> {"job_id": "..."}
    PUT    /jobs/{id}/input/{name}    raw body: the song (`source.<ext>`) or `lyrics.json`
    PUT    /jobs/{id}/cache/{name}    raw body: an existing cache file to reuse
    POST   /jobs/{id}/start
    GET    /jobs/{id}                 -> {"state", "pct", "msg", "error_kind", "files"}
    GET    /jobs/{id}/cache/{name}    a result file
    DELETE /jobs/{id}
"""

from pathlib import Path

import modal

ANALYZER_DIR = Path(__file__).resolve().parent.parent / "app-core" / "analyzer"
TORCH_INDEX = "https://download.pytorch.org/whl/cu128"

image = (
    modal.Image.from_registry("nvidia/cuda:12.6.2-cudnn-runtime-ubuntu24.04", add_python="3.11")
    .apt_install("ffmpeg", "git", "clang", "build-essential")
    .pip_install("uv")
    .run_commands(
        "uv pip install --system cython setuptools",
        "uv pip install --system 'demucs>=4.0.0' 'whisperx>=3.8.7rc1' soundfile "
        "'huggingface_hub>=0.27.0' 'transformers>=5.13.0' 'audio-separator[gpu]>=0.25' "
        "'onnx-asr>=0.5.0' 'onnxruntime>=1.17' 'fugashi[unidic-lite]>=1.3' 'pykakasi>=2.3' "
        "'jieba>=0.42' 'pypinyin>=0.50' 'ToJyutping>=3.0' 'hangul-romanize>=0.1.0' "
        "'nagisa>=0.2.11' 'soynlp>=0.0.493'",
        "uv pip install --system --reinstall-package torch --reinstall-package torchaudio "
        "--reinstall-package torchvision torch==2.10.0 torchaudio==2.10.0 torchvision==0.25.0 "
        f"--index-url {TORCH_INDEX}",
        "uv pip install --system --reinstall-package onnxruntime-gpu onnxruntime-gpu",
        "uv pip install --system 'fastapi>=0.115'",
    )
    .env(
        {
            "TORCH_HOME": "/models/torch",
            "HF_HOME": "/models/huggingface",
            "NLTK_DATA": "/models/nltk_data",
            "ONNX_ASR_CACHE_DIR": "/models/onnx_asr",
            "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
            "PYTHONWARNINGS": "ignore",
        }
    )
    .add_local_dir(str(ANALYZER_DIR), "/analyzer")
)

app = modal.App("nightingale-analyzer", image=image)
models = modal.Volume.from_name("nightingale-models", create_if_missing=True)
progress = modal.Dict.from_name("nightingale-analyzer-progress", create_if_missing=True)

JOBS_ROOT = "/tmp/nightingale-jobs"
JOB_TTL_SECONDS = 3600
MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
UPLOAD_KINDS = ("input", "cache")
MAX_GPU_CONTAINERS = 3
PROGRESS_INTERVAL_SECONDS = 1.0


def read_dir(path: str) -> dict[str, bytes]:
    import os

    files = {}
    for name in os.listdir(path):
        with open(os.path.join(path, name), "rb") as handle:
            files[name] = handle.read()
    return files


@app.function(
    gpu="A10",
    cpu=4,
    memory=16384,
    timeout=3600,
    scaledown_window=60,
    max_containers=MAX_GPU_CONTAINERS,
    volumes={"/models": models},
)
def analyze(job_id: str, settings: dict, inputs: dict, cache_files: dict) -> dict:
    """Runs one song through the pipeline and returns the new cache files."""
    import os
    import shutil
    import sys
    import tempfile
    import time
    import traceback

    sys.path.insert(0, "/analyzer")
    from audio import set_vocal_threshold_pct
    from gpu import end_of_song_cleanup, hard_free_gpu
    from pipeline import run_pipeline
    from whisper_compat import detect_device, is_oom, set_align_backend, set_progress_sink

    base = tempfile.mkdtemp(prefix="nightingale-")
    input_dir = os.path.join(base, "input")
    cache_dir = os.path.join(base, "cache")
    for directory, files in ((input_dir, inputs), (cache_dir, cache_files)):
        os.makedirs(directory)
        for name, data in files.items():
            with open(os.path.join(directory, os.path.basename(name)), "wb") as handle:
                handle.write(data)

    last_report = 0.0

    def on_progress(pct, msg):
        nonlocal last_report
        now = time.monotonic()
        pct = max(0, min(100, int(pct)))
        if pct < 100 and now - last_report < PROGRESS_INTERVAL_SECONDS:
            return
        last_report = now
        try:
            progress[job_id] = {"pct": pct, "msg": str(msg)[:200]}
        except Exception:
            pass

    def snapshot() -> dict[str, tuple[int, int]]:
        return {
            name: (stat.st_size, stat.st_mtime_ns)
            for name in os.listdir(cache_dir)
            for stat in [os.stat(os.path.join(cache_dir, name))]
        }

    sources = [name for name in os.listdir(input_dir) if name.startswith("source.")]
    lyrics_path = os.path.join(input_dir, "lyrics.json")
    seeded = snapshot()
    on_progress(0, "")
    try:
        if len(sources) != 1:
            raise RuntimeError("expected exactly one uploaded source file")
        set_progress_sink(on_progress)
        set_align_backend(settings["align_backend"])
        set_vocal_threshold_pct(settings["vocal_detection_threshold_pct"])
        run_pipeline(
            os.path.join(input_dir, sources[0]), cache_dir, settings["hash"], detect_device(),
            model_name=settings["model"],
            beam_size=settings["beam_size"],
            batch_size=settings["batch_size"],
            separator=settings["separator"],
            engine=settings["engine"],
            lyrics_path=lyrics_path if os.path.isfile(lyrics_path) else None,
            language_override=settings["language"],
            whisper_model=None,
            pre_align_cleanup=end_of_song_cleanup,
            free_gpu_fn=hard_free_gpu,
            skip_transcription=settings["skip_transcription"],
        )
        changed = [name for name, stat in snapshot().items() if seeded.get(name) != stat]
        files = {}
        for name in sorted(changed):
            with open(os.path.join(cache_dir, name), "rb") as handle:
                files[name] = handle.read()
        return {"state": "done", "files": files}
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        return {
            "state": "error",
            "error_kind": "oom" if is_oom(str(error)) else "generic",
            "msg": str(error)[:500],
        }
    finally:
        end_of_song_cleanup()
        models.commit()
        shutil.rmtree(base, ignore_errors=True)
        try:
            progress.pop(job_id, None)
        except Exception:
            pass


@app.function(
    cpu=1,
    memory=4096,
    timeout=3600,
    scaledown_window=300,
    max_containers=1,
    secrets=[modal.Secret.from_name("nightingale-analyzer")],
)
@modal.concurrent(max_inputs=64)
@modal.asgi_app()
def web():
    import hmac
    import os
    import re
    import secrets
    import shutil
    import sys
    import threading
    import time
    import traceback
    from concurrent.futures import ThreadPoolExecutor

    from fastapi import FastAPI, HTTPException, Request
    from fastapi.responses import FileResponse

    sys.path.insert(0, "/analyzer")

    token = os.environ.get("NIGHTINGALE_ANALYZER_TOKEN", "")
    if len(token) < 24:
        raise RuntimeError("NIGHTINGALE_ANALYZER_TOKEN must be set to at least 24 characters")

    name_pattern = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._#-]{0,127}$")
    job_id_pattern = re.compile(r"^[0-9a-f]{32}$")
    hash_pattern = re.compile(r"^[A-Za-z0-9]{8,128}$")

    jobs: dict[str, dict] = {}
    jobs_lock = threading.Lock()
    waiters = ThreadPoolExecutor(max_workers=16)
    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def authorize(request: Request) -> None:
        supplied = request.headers.get("authorization", "")
        if not hmac.compare_digest(supplied.encode(), f"Bearer {token}".encode()):
            raise HTTPException(status_code=401, detail="unauthorized")

    def job_dir(job_id: str) -> str:
        return os.path.join(JOBS_ROOT, job_id)

    def get_job(job_id: str) -> dict:
        if not job_id_pattern.match(job_id):
            raise HTTPException(status_code=404, detail="unknown job")
        with jobs_lock:
            job = jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="unknown job")
        return job

    def file_path(job_id: str, kind: str, name: str) -> str:
        if kind not in UPLOAD_KINDS or not name_pattern.match(name):
            raise HTTPException(status_code=400, detail="invalid file name")
        return os.path.join(job_dir(job_id), kind, name)

    def drop_job(job_id: str) -> None:
        with jobs_lock:
            jobs.pop(job_id, None)
        shutil.rmtree(job_dir(job_id), ignore_errors=True)

    def purge_stale_jobs() -> None:
        cutoff = time.time() - JOB_TTL_SECONDS
        with jobs_lock:
            stale = [jid for jid, job in jobs.items() if job["created"] < cutoff and job["state"] != "running"]
        for jid in stale:
            drop_job(jid)

    def cache_snapshot(job_id: str) -> dict[str, tuple[int, int]]:
        cache = os.path.join(job_dir(job_id), "cache")
        snapshot = {}
        for name in os.listdir(cache):
            stat = os.stat(os.path.join(cache, name))
            snapshot[name] = (stat.st_size, stat.st_mtime_ns)
        return snapshot

    def run_job(job_id: str) -> None:
        with jobs_lock:
            job = jobs.get(job_id)
        if job is None or job["cancelled"]:
            drop_job(job_id)
            return

        base = job_dir(job_id)
        cache_dir = os.path.join(base, "cache")
        try:
            call = analyze.spawn(
                job_id,
                job["settings"],
                read_dir(os.path.join(base, "input")),
                read_dir(cache_dir),
            )
            job["call"] = call
            if job["cancelled"]:
                call.cancel()
            result = call.get()
            if result.get("state") != "done":
                job["error_kind"] = result.get("error_kind") or "generic"
                job["msg"] = str(result.get("msg") or "analysis failed")[:500]
                job["state"] = "error"
                return
            listed = []
            for name, data in sorted(result["files"].items()):
                path = file_path(job_id, "cache", name)
                with open(path, "wb") as handle:
                    handle.write(data)
                listed.append({"name": name, "size": len(data)})
            job["files"] = listed
            job["pct"] = 100
            job["state"] = "done"
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            job["error_kind"] = "generic"
            job["msg"] = str(error)[:500]
            job["state"] = "error"
        finally:
            if job["cancelled"]:
                drop_job(job_id)

    def setting(body: dict, key: str, kind, default, allowed=None):
        value = body.get(key, default)
        if value is None and default is None:
            return None
        if isinstance(value, bool) != (kind is bool) or not isinstance(value, kind):
            raise HTTPException(status_code=400, detail=f"invalid {key}")
        if isinstance(value, str) and not re.match(r"^[A-Za-z0-9._-]{1,64}$", value):
            raise HTTPException(status_code=400, detail=f"invalid {key}")
        if allowed is not None and value not in allowed:
            raise HTTPException(status_code=400, detail=f"invalid {key}")
        return value

    @api.post("/jobs")
    async def create_job(request: Request):
        authorize(request)
        purge_stale_jobs()
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="invalid settings")
        file_hash = body.get("hash")
        if not isinstance(file_hash, str) or not hash_pattern.match(file_hash):
            raise HTTPException(status_code=400, detail="invalid hash")
        beam_size = setting(body, "beam_size", int, 8)
        batch_size = setting(body, "batch_size", int, 8)
        threshold = body.get("vocal_detection_threshold_pct")
        if threshold is not None and (isinstance(threshold, bool) or not isinstance(threshold, (int, float))):
            raise HTTPException(status_code=400, detail="invalid vocal_detection_threshold_pct")
        if not (1 <= beam_size <= 32 and 1 <= batch_size <= 64):
            raise HTTPException(status_code=400, detail="invalid beam_size or batch_size")
        settings = {
            "hash": file_hash,
            "model": setting(body, "model", str, "large-v3"),
            "beam_size": beam_size,
            "batch_size": batch_size,
            "separator": setting(body, "separator", str, "karaoke", allowed=("karaoke", "demucs")),
            "engine": setting(body, "engine", str, "whisper"),
            "align_backend": setting(body, "align_backend", str, "whisperx"),
            "vocal_detection_threshold_pct": threshold,
            "language": setting(body, "language", str, None),
            "skip_transcription": setting(body, "skip_transcription", bool, False),
        }
        job_id = secrets.token_hex(16)
        for kind in UPLOAD_KINDS:
            os.makedirs(os.path.join(job_dir(job_id), kind))
        with jobs_lock:
            jobs[job_id] = {
                "state": "created",
                "pct": 0,
                "msg": "",
                "error_kind": None,
                "files": [],
                "settings": settings,
                "created": time.time(),
                "uploaded": 0,
                "cancelled": False,
                "call": None,
            }
        return {"job_id": job_id}

    @api.put("/jobs/{job_id}/{kind}/{name}")
    async def upload_file(job_id: str, kind: str, name: str, request: Request):
        authorize(request)
        job = get_job(job_id)
        if job["state"] != "created":
            raise HTTPException(status_code=409, detail="job already started")
        path = file_path(job_id, kind, name)
        try:
            with open(path, "wb") as out:
                async for chunk in request.stream():
                    job["uploaded"] += len(chunk)
                    if job["uploaded"] > MAX_UPLOAD_BYTES:
                        raise HTTPException(status_code=413, detail="upload too large")
                    out.write(chunk)
        except HTTPException:
            os.remove(path)
            raise
        return {"size": os.path.getsize(path)}

    @api.post("/jobs/{job_id}/start")
    async def start_job(job_id: str, request: Request):
        authorize(request)
        job = get_job(job_id)
        with jobs_lock:
            if job["state"] != "created":
                raise HTTPException(status_code=409, detail="job already started")
            job["state"] = "queued"
        waiters.submit(run_job, job_id)
        return {"state": "queued"}

    @api.get("/jobs/{job_id}")
    async def job_status(job_id: str, request: Request):
        authorize(request)
        job = get_job(job_id)
        if job["state"] in ("queued", "running"):
            reported = await progress.get.aio(job_id)
            if reported:
                job["state"] = "running"
                job["pct"] = reported["pct"]
                job["msg"] = reported["msg"]
        return {key: job[key] for key in ("state", "pct", "msg", "error_kind", "files")}

    @api.get("/jobs/{job_id}/cache/{name}")
    async def download_file(job_id: str, name: str, request: Request):
        authorize(request)
        job = get_job(job_id)
        if job["state"] != "done" or name not in {entry["name"] for entry in job["files"]}:
            raise HTTPException(status_code=404, detail="unknown file")
        return FileResponse(file_path(job_id, "cache", name), media_type="application/octet-stream")

    @api.delete("/jobs/{job_id}")
    async def delete_job(job_id: str, request: Request):
        authorize(request)
        job = get_job(job_id)
        with jobs_lock:
            job["cancelled"] = True
            busy = job["state"] in ("queued", "running")
            call = job["call"]
        if call is not None and busy:
            await call.cancel.aio()
        if not busy:
            drop_job(job_id)
        return {"deleted": True}

    return api
