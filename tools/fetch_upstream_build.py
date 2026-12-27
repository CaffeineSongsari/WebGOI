"""Download the browser (Unity WebGL) build used by the GitHub Pages site.

The upstream PC release in this folder is a Windows build and cannot run in a
browser, so the static site is assembled from the community WebGL build.
Re-run this script to restore Build/ and TemplateData/ if they are missing.
It downloads the pristine upstream files, then runs tools/patch_build.py to
disable the broken ImpactBlur sprites (they render as white quads in WebGL).

Usage: python tools/fetch_upstream_build.py
Requirements: pip install requests UnityPy
"""
from __future__ import annotations

import concurrent.futures as cf
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
RAW = "https://raw.githubusercontent.com/genizy/web-port/main/getting-over-it"
WORKERS = 10
RETRIES = 5
CHUNK = 1 << 20

DATA_PARTS = 32
WASM_PARTS = 2
DATA_PART_SIZE = 20_866_662
WASM_PART_SIZES = {1: 20_866_662, 2: 18_685_878}
DATA_LAST_SIZE = 5_313_526
PATCHED_LAST_SIZE = 6_242_754

TEMPLATE_FILES = {
    "MemoryProfiler.png": 665,
    "favicon.ico": 2305,
    "fullscreen-button.png": 175,
    "progress-bar-empty-dark.png": 96,
    "progress-bar-empty-light.png": 109,
    "progress-bar-full-dark.png": 74,
    "progress-bar-full-light.png": 84,
    "style.css": 1428,
    "unity-logo-dark.png": 3042,
    "unity-logo-light.png": 3077,
    "webgl-logo.png": 2947,
    "webmemd-icon.png": 1670,
}


def manifest() -> list[tuple[str, str, int]]:
    files: list[tuple[str, str, int]] = [
        ("Build/GettingOverIt.loader.js", "Build/GettingOverIt.loader.js", 20_642),
        ("Build/GettingOverIt.framework.js", "Build/GettingOverIt.framework.js", 410_241),
    ]
    for i in range(1, DATA_PARTS + 1):
        size = DATA_LAST_SIZE if i == DATA_PARTS else DATA_PART_SIZE
        files.append((f"Build/GettingOverIt.data.part{i}", f"Build/GettingOverIt.data.part{i}", size))
    for i in range(1, WASM_PARTS + 1):
        files.append((f"Build/GettingOverIt.wasm.part{i}", f"Build/GettingOverIt.wasm.part{i}", WASM_PART_SIZES[i]))
    for name, size in TEMPLATE_FILES.items():
        files.append((f"TemplateData/{name}", f"TemplateData/{name}", size))
    return files


def download(rel_url: str, rel_dest: str, expected: int, lock: threading.Lock, state: dict) -> None:
    dest = ROOT / rel_dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size == expected:
        with lock:
            state["done"] += 1
            state["bytes"] += expected
        return

    tmp = dest.with_suffix(dest.suffix + ".tmp")
    url = f"{RAW}/{rel_url}"
    for attempt in range(1, RETRIES + 1):
        try:
            have = tmp.stat().st_size if tmp.exists() else 0
            headers = {"User-Agent": "WebGOI-build-fetch/1.0"}
            if have:
                headers["Range"] = f"bytes={have}-"
            with requests.get(url, headers=headers, stream=True, timeout=60) as r:
                if r.status_code not in (200, 206):
                    raise RuntimeError(f"HTTP {r.status_code}")
                if r.status_code == 200:
                    have = 0
                    mode = "wb"
                else:
                    mode = "ab"
                with open(tmp, mode) as f:
                    for chunk in r.iter_content(CHUNK):
                        if not chunk:
                            continue
                        f.write(chunk)
                        with lock:
                            state["bytes"] += len(chunk)
            if tmp.stat().st_size != expected:
                raise RuntimeError(f"size mismatch {tmp.stat().st_size} != {expected}")
            os.replace(tmp, dest)
            with lock:
                state["done"] += 1
            return
        except Exception as exc:  # noqa: BLE001
            if attempt == RETRIES:
                raise
            with lock:
                state["errors"] += 1
            print(f"retry {attempt} for {rel_dest}: {exc}", flush=True)
            time.sleep(2 * attempt)


def main() -> int:
    # The committed Build/ payload is patched (and a previous run may have been
    # interrupted), so always re-download every data part from scratch. Skipping
    # same-sized parts could mix patched parts with pristine ones and corrupt
    # the UnityWebData container.
    old_parts = list((ROOT / "Build").glob("GettingOverIt.data.part*"))
    if old_parts:
        print(f"Removing {len(old_parts)} existing Build/GettingOverIt.data.part* ...", flush=True)
        for part in old_parts:
            part.unlink()

    files = manifest()
    total = sum(f[2] for f in files)
    state = {"done": 0, "bytes": 0, "errors": 0}
    lock = threading.Lock()
    t0 = time.time()

    def report() -> None:
        while True:
            time.sleep(5)
            with lock:
                done, got, errs = state["done"], state["bytes"], state["errors"]
            elapsed = max(time.time() - t0, 0.001)
            print(
                f"[{elapsed:6.0f}s] {done}/{len(files)} files  {got/1048576:6.1f}/{total/1048576:.1f} MiB"
                f"  ({got/1048576/elapsed:5.1f} MiB/s, retries={errs})",
                flush=True,
            )
            if done >= len(files):
                return

    threading.Thread(target=report, daemon=True).start()
    failed = 0
    with cf.ThreadPoolExecutor(max_workers=WORKERS) as ex:
        futures = [ex.submit(download, *f, lock, state) for f in files]
        for fut in cf.as_completed(futures):
            try:
                fut.result()
            except Exception as exc:  # noqa: BLE001
                failed += 1
                print(f"FAILED: {exc}", flush=True)
    elapsed = time.time() - t0
    print(f"finished in {elapsed:.0f}s, failures={failed}, total={total/1048576:.1f} MiB")
    if failed:
        return 1
    patch_script = ROOT / "tools" / "patch_build.py"
    print("Applying ImpactBlur patch (tools/patch_build.py) ...", flush=True)
    return subprocess.call([sys.executable, str(patch_script)])


if __name__ == "__main__":
    sys.exit(main())
