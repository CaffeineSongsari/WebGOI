"""Patch the upstream browser build: disable the broken ImpactBlur sprites.

The community WebGL build ships the game's five "Unlit_MotionBlurSprite"
materials with Unity's built-in Particles/Standard Unlit shader (no texture),
so every hammer impact draws a huge opaque white rectangle instead of the
original motion-blur sprite. The ImpactBlur MonoBehaviour on the
"ImpactSprites" object still owns the list of those five sprites; emptying
that list makes ImpactBlur.Impact() / Update() no-ops (no exceptions, no
white squares), while sparks, debris and dust particles keep working.

This script patches the raw MonoBehaviour inside data.unity3d (AssetBundle),
rebuilds GettingOverIt.data (UnityWebData container) and re-splits it into
32 chunks (last chunk grows from 5,313,526 to 6,242,754 bytes because the
re-saved bundle is ~0.9 MB larger). assets/app.js expects that new size.

Usage:
    python tools/fetch_upstream_build.py   # downloads the pristine upstream build
    python tools/patch_build.py            # applies this patch (also called by fetch)

Requirements: pip install UnityPy  (needs ~3-4 GB free RAM, ~3 GB temp disk)
"""
from __future__ import annotations

import shutil
import struct
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD_DIR = ROOT / "Build"

DATA_PARTS = 32
DATA_PART_SIZE = 20_866_662
UPSTREAM_LAST_SIZE = 5_313_526
PATCHED_LAST_SIZE = 6_242_754
PATCHED_DATA_SIZE = 653_109_276
PART_RE = "GettingOverIt.data.part"


def data_parts(build_dir: Path) -> list[Path]:
    return sorted(
        (build_dir.glob(f"{PART_RE}*")),
        key=lambda p: int(p.name.rsplit("part", 1)[-1]),
    )


def merge_parts(parts: list[Path], dest: Path) -> None:
    with open(dest, "wb") as out:
        for part in parts:
            with open(part, "rb") as f:
                shutil.copyfileobj(f, out, 1 << 24)


def parse_container(merged: Path):
    with open(merged, "rb") as f:
        magic = f.read(16)
        if magic != b"UnityWebData1.0\x00":
            raise RuntimeError("Unexpected container header (not UnityWebData1.0)")
        header_size = struct.unpack("<I", f.read(4))[0]
        entries = []
        pos = 20
        while pos < header_size:
            f.seek(pos)
            offset, size, path_len = struct.unpack("<III", f.read(12))
            path = f.read(path_len).decode("utf-8")
            entries.append([path, offset, size])
            pos += 12 + path_len
    return header_size, entries


def patch_bundle(src: Path, dest: Path) -> None:
    import gc

    import UnityPy  # imported lazily so --help/style checks work without it

    # Load from bytes (not a path) so the source file handle is not kept open
    # on Windows, where the caller deletes the extracted bundle afterwards.
    src_bytes = src.read_bytes()
    env = UnityPy.load(src_bytes)
    if len(env.files) != 1:
        raise RuntimeError(f"Expected one AssetBundle in data.unity3d, got {len(env.files)}")

    target = None
    for reader in env.objects:
        if reader.type.name != "GameObject":
            continue
        try:
            go = reader.read()
        except Exception:
            continue
        if go.m_Name != "ImpactSprites":
            continue
        for comp in go.m_Component:
            ptr = comp[1] if isinstance(comp, (tuple, list)) else comp.component
            obj = reader.assets_file.objects.get(ptr.path_id)
            if obj is not None and obj.type.name == "MonoBehaviour" and obj.assets_file.name == "level1":
                target = obj
                break
        if target is not None:
            break
    if target is None:
        raise RuntimeError("ImpactSprites MonoBehaviour was not found (unexpected upstream build?)")

    raw = target.get_raw_data()
    # Layout (IL2CPP MonoBehaviour, no type tree):
    #   m_GameObject(12) m_Enabled(1+3 pad) m_Script(12) m_Name(4+len)
    #   sprites: i32 count + count * PPtr(12), shrinkTime: f32
    name_len = struct.unpack_from("<i", raw, 28)[0]
    count_off = 32 + name_len
    count = struct.unpack_from("<i", raw, count_off)[0]
    if count < 1 or count_off + 4 + count * 12 + 4 != len(raw):
        raise RuntimeError(f"Unexpected ImpactBlur field layout (raw={len(raw)} bytes, count={count})")
    shrink_time = struct.unpack_from("<f", raw, count_off + 4 + count * 12)[0]
    if not (0.0 < shrink_time < 1.0):
        raise RuntimeError(f"Unexpected shrinkTime={shrink_time}; refusing to patch")

    new_raw = raw[:count_off] + struct.pack("<i", 0) + raw[-4:]
    print(f"ImpactBlur: {count} sprites -> 0 (shrinkTime={shrink_time:.3f}, raw {len(raw)} -> {len(new_raw)} bytes)")
    target.set_raw_data(new_raw)

    bundle = next(iter(env.files.values()))
    patched = bundle.save(packer="original")
    dest.write_bytes(patched)
    print(f"Patched data.unity3d bundle: {len(patched):,} bytes")
    del target, bundle, env, src_bytes, patched
    gc.collect()


class PartWriter:
    """Sequential writer that splits a byte stream into 20,866,662-byte parts."""

    def __init__(self, out_dir: Path):
        self.out_dir = out_dir
        self.index = 1
        self.file = None
        self.written_in_part = 0
        self.total = 0

    def write(self, data: bytes) -> None:
        view = memoryview(data)
        while len(view):
            if self.file is None:
                self.file = open(self.out_dir / f"{PART_RE}{self.index}", "wb")
                self.written_in_part = 0
            space = DATA_PART_SIZE - self.written_in_part
            chunk = view[:space]
            self.file.write(chunk)
            self.written_in_part += len(chunk)
            self.total += len(chunk)
            view = view[len(chunk):]
            if self.written_in_part == DATA_PART_SIZE:
                self.file.close()
                self.file = None
                self.index += 1

    def close(self) -> None:
        if self.file is not None:
            self.file.close()
            self.file = None

    @property
    def count(self) -> int:
        if self.file is not None:
            return self.index
        return self.index - 1


def main() -> int:
    parts = data_parts(BUILD_DIR)
    if len(parts) == DATA_PARTS and parts[-1].stat().st_size == PATCHED_LAST_SIZE:
        print("Build/ already contains the patched payload; nothing to do.")
        return 0
    if len(parts) != DATA_PARTS:
        print(f"Expected {DATA_PARTS} data parts in Build/, found {len(parts)}. Run tools/fetch_upstream_build.py first.")
        return 1
    expected = [DATA_PART_SIZE] * (DATA_PARTS - 1) + [UPSTREAM_LAST_SIZE]
    sizes = [p.stat().st_size for p in parts]
    if sizes != expected:
        print("Build/ data parts are neither pristine upstream nor the final patched payload.")
        print("Delete Build/GettingOverIt.data.part* and run tools/fetch_upstream_build.py again.")
        return 1

    tmp = Path(tempfile.mkdtemp(prefix="goi-patch-"))
    try:
        merged = tmp / "GettingOverIt.data.upstream"
        print("Merging upstream parts...")
        merge_parts(parts, merged)
        header_size, entries = parse_container(merged)

        data_entry = next(e for e in entries if e[0] == "data.unity3d")
        data_src = tmp / "data.unity3d"
        data_patched = tmp / "data.unity3d.patched"
        with open(merged, "rb") as f, open(data_src, "wb") as out:
            f.seek(data_entry[1])
            remaining = data_entry[2]
            while remaining > 0:
                chunk = f.read(min(remaining, 1 << 24))
                out.write(chunk)
                remaining -= len(chunk)

        print("Patching ImpactSprites MonoBehaviour via UnityPy (this takes ~1 minute)...")
        patch_bundle(data_src, data_patched)
        data_src.unlink()

        patched_size = data_patched.stat().st_size
        new_entries = []
        cursor = header_size
        for path, _offset, size in entries:
            if path == "data.unity3d":
                size = patched_size
            new_entries.append((path, cursor, size))
            cursor += size
        total = cursor
        print(f"Rebuilt container: {total:,} bytes ({len(new_entries)} files)")
        if total != PATCHED_DATA_SIZE:
            print(f"Warning: container size {total:,} differs from assets/app.js DATA_LAST_SIZE expectation ({PATCHED_DATA_SIZE:,}).")
            last_size = total - DATA_PART_SIZE * (DATA_PARTS - 1)
            print(f"Expected last part size: {last_size:,}")

        header_parts = [b"UnityWebData1.0\x00", struct.pack("<I", header_size)]
        for path, offset, size in new_entries:
            pb = path.encode("utf-8")
            header_parts.append(struct.pack("<III", offset, size, len(pb)) + pb)
        header = b"".join(header_parts)
        assert len(header) == header_size

        out_dir = tmp / "parts"
        out_dir.mkdir()
        writer = PartWriter(out_dir)
        writer.write(header)
        with open(data_patched, "rb") as f:
            shutil.copyfileobj(f, writer, 1 << 24)  # type: ignore[arg-type]
        with open(merged, "rb") as f:
            # Everything after data.unity3d, in the original order.
            for path, offset, size in entries:
                if path == "data.unity3d":
                    continue
                f.seek(offset)
                remaining = size
                while remaining > 0:
                    chunk = f.read(min(remaining, 1 << 24))
                    writer.write(chunk)
                    remaining -= len(chunk)
        writer.close()
        new_parts = data_parts(out_dir)
        print(f"Split into {len(new_parts)} parts; sizes: {new_parts[0].stat().st_size:,} x{len(new_parts) - 1} + {new_parts[-1].stat().st_size:,}")
        if writer.total != total or len(new_parts) != DATA_PARTS or new_parts[-1].stat().st_size != PATCHED_LAST_SIZE:
            raise RuntimeError("Rebuilt parts do not match the expected layout")

        for part in parts:
            part.unlink()
        for part in new_parts:
            shutil.move(str(part), str(BUILD_DIR / part.name))
        print("Build/ updated with the patched payload.")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
