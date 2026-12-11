# Card 9b-2: transcribes the kept takes of a recording run with Whisper (faster-whisper) on this computer,
# with the settings fixed in the card's plan before any recording. It writes
# <run folder>/whisper_<device>-<compute type>.jsonl: a setup line, then one result line per kept take.
# It prints no transcripts. The model, and everything it downloads or caches, stays in stt_local/,
# which git ignores. Run it with the project's own Python environment:
#   stt_local/venv/Scripts/python stt/whisper_run.py --device cpu  --run stt_local/runs/<run id>
#   stt_local/venv/Scripts/python stt/whisper_run.py --device cuda --run stt_local/runs/<run id>
import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCAL = ROOT / "stt_local"
os.environ["HF_HOME"] = str(LOCAL / "hf_home")  # Hugging Face's own files stay in the project too
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

MODEL = "large-v3-turbo"
# Fixed in the plan: int8 with 8 threads on the CPU (one per performance core; the library's default is 4),
# float16 on the GPU. Everything else is faster-whisper's default: beam size 5, no voice-activity filter,
# no prompt. Only the language is set, per phrase, as the browser's recognizer is told.
SETTINGS = {"cpu": {"compute_type": "int8", "cpu_threads": 8}, "cuda": {"compute_type": "float16", "cpu_threads": 0}}


def use_cudnn_from_venv():
    """NVIDIA's cuDNN, installed with pip, sits in site-packages/nvidia/cudnn/bin; Windows must be told."""
    for base in sys.path:
        bin_dir = Path(base) / "nvidia" / "cudnn" / "bin"
        if bin_dir.is_dir():
            os.add_dll_directory(str(bin_dir))
            os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ["PATH"]
            return str(bin_dir)
    return None


def kept_takes(run_dir):
    """The kept take of each phrase: the last take that no retake replaced. Practice phrases are left out."""
    events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    retaken = {(e["phrase"], e["attempt"]) for e in events if e["type"] == "retake"}
    kept = {}
    for e in events:
        if e["type"] == "take" and (e["phrase"], e["attempt"]) not in retaken:
            kept[e["phrase"]] = e
    return [(e["phrase"], e["attempt"], run_dir / e["file"], "zh" if e["lang"] == "zh-CN" else "en") for e in kept.values() if not e["phrase"].startswith("p-")]


def main():
    parser = argparse.ArgumentParser(description="Whisper over a recording run's kept takes")
    parser.add_argument("--device", choices=["cpu", "cuda"], required=True)
    parser.add_argument("--run", required=True, help="a run folder, such as stt_local/runs/<run id>")
    args = parser.parse_args()
    run_dir = Path(args.run)
    cudnn = use_cudnn_from_venv() if args.device == "cuda" else None

    import ctranslate2  # imported only now, so the DLL folder above is known first
    import faster_whisper
    from faster_whisper import WhisperModel

    settings = SETTINGS[args.device]
    started = time.perf_counter()
    model = WhisperModel(MODEL, device=args.device, compute_type=settings["compute_type"], cpu_threads=settings["cpu_threads"], download_root=str(LOCAL / "models"))
    load_ms = (time.perf_counter() - started) * 1000

    jobs = kept_takes(run_dir)
    if not jobs:
        sys.exit(f"no kept takes in {run_dir}")
    # One warm-up transcription, not in the results (the plan: exclude one warm-up).
    started = time.perf_counter()
    segments, _ = model.transcribe(str(jobs[0][2]), language=jobs[0][3])
    list(segments)
    warmup_ms = (time.perf_counter() - started) * 1000

    lines = [{
        "type": "setup", "model": MODEL, "device": args.device, "compute_type": settings["compute_type"],
        "cpu_threads": settings["cpu_threads"], "faster_whisper": faster_whisper.__version__, "ctranslate2": ctranslate2.__version__,
        "python": sys.version.split()[0], "cudnn_from_venv": cudnn is not None, "load_ms": round(load_ms), "warmup_ms": round(warmup_ms),
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }]
    for phrase, attempt, path, language in jobs:
        started = time.perf_counter()
        segments, info = model.transcribe(str(path), language=language)  # lazy: most of the work happens when read
        called = time.perf_counter()
        text = "".join(segment.text for segment in segments)  # the timer runs until all the text is out
        done = time.perf_counter()
        lines.append({
            "type": "result", "phrase": phrase, "attempt": attempt, "file": path.name, "language": language, "text": text.strip(),
            "transcribe_ms": round((done - started) * 1000, 1), "call_ms": round((called - started) * 1000, 1), "audio_s": round(info.duration, 2),
        })
    out = run_dir / f"whisper_{args.device}-{settings['compute_type']}.jsonl"
    out.write_text("".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines), encoding="utf-8")
    print(f"Whisper {MODEL} on {args.device} ({settings['compute_type']}): {len(jobs)} takes, model loaded in {load_ms:.0f} ms, warm-up {warmup_ms:.0f} ms. Wrote {out.name}.")


if __name__ == "__main__":
    main()
