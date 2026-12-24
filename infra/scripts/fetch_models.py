#!/usr/bin/env python3
"""Baixa e valida hashes SHA-256 de pesos open-source para execucao local offline.

Este script roda exclusivamente no HOST (fora dos containers). Os workers Python
operam em rede interna sem egress (egress zero) e montam `models/weights/` como `:ro`.
"""

from __future__ import annotations

import hashlib
import json
import sys
import urllib.request
from pathlib import Path
from typing import Any

MODELS: dict[str, dict[str, str]] = {
    "birefnet": {
        "repo": "onnx-community/BiRefNet-ONNX",
        "license": "MIT",
        "filename": "birefnet/model_fp16.onnx",
        "url": "https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model_fp16.onnx",
        "format": "onnx-fp16",
    },
    "realesrgan": {
        "repo": "othytenk/realesrgan-x4plus",
        "license": "BSD-3-Clause",
        "filename": "realesrgan/realesrgan_x4plus_fp16.onnx",
        "url": "https://huggingface.co/othytenk/realesrgan-x4plus/resolve/main/realesrgan_x4plus_fp16.onnx",
        "format": "onnx-fp16",
    },
    "lama": {
        "repo": "Carve/LaMa-ONNX",
        "license": "Apache-2.0",
        "filename": "lama/lama_fp32.onnx",
        "url": "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
        "format": "onnx-fp32",
    },
}

DEFAULT_WEIGHTS_DIR = Path(__file__).resolve().parents[2] / "models" / "weights"
MANIFEST_NAME = "manifest.sha256.json"
CHUNK_SIZE = 1024 * 1024


def compute_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(CHUNK_SIZE):
            digest.update(chunk)
    return digest.hexdigest()


def load_manifest(manifest_path: Path) -> dict[str, Any]:
    if not manifest_path.is_file():
        return {"schemaVersion": "1.0", "models": {}}
    return dict(json.loads(manifest_path.read_text(encoding="utf-8")))


def save_manifest(manifest_path: Path, data: dict[str, Any]) -> None:
    manifest_path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "gdet-fetch-models/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp, part.open("wb") as out:  # noqa: S310
            total_raw = resp.headers.get("Content-Length")
            total = int(total_raw) if total_raw and total_raw.isdigit() else 0
            downloaded = 0
            last_pct = -1
            while chunk := resp.read(CHUNK_SIZE):
                out.write(chunk)
                downloaded += len(chunk)
                if total > 0:
                    pct = int(downloaded * 100 / total)
                    if pct >= last_pct + 5 or pct == 100:
                        last_pct = pct
                        mb_done = downloaded / (1024 * 1024)
                        mb_total = total / (1024 * 1024)
                        print(f"  {pct:3d}% ({mb_done:.1f}/{mb_total:.1f} MiB)", flush=True)
        part.replace(dest)
    except Exception:
        if part.exists():
            part.unlink()
        raise


def fetch_model(key: str, weights_dir: Path) -> None:
    spec = MODELS[key]
    target = weights_dir / spec["filename"]
    manifest_path = weights_dir / MANIFEST_NAME
    manifest = load_manifest(manifest_path)
    existing_entry = manifest.get("models", {}).get(spec["filename"])

    if target.is_file():
        actual = compute_sha256(target)
        expected = existing_entry.get("sha256") if isinstance(existing_entry, dict) else None
        if expected and actual == expected:
            print(f"[ok] {spec['filename']} ja presente e hash SHA-256 verificado.")
            return
        if expected and actual != expected:
            print(
                f"[aviso] hash divergente para {spec['filename']}; baixando novamente.",
                file=sys.stderr,
            )
            target.unlink()
        else:
            print(f"[ok] {spec['filename']} encontrado; registrando SHA-256 no manifest.")
            manifest.setdefault("models", {})[spec["filename"]] = {
                "repo": spec["repo"],
                "license": spec["license"],
                "format": spec["format"],
                "sizeBytes": target.stat().st_size,
                "sha256": actual,
            }
            save_manifest(manifest_path, manifest)
            return

    print(f"[download] {spec['repo']} ({spec['license']}) -> {target}")
    download_file(spec["url"], target)
    actual = compute_sha256(target)
    size_bytes = target.stat().st_size
    manifest.setdefault("models", {})[spec["filename"]] = {
        "repo": spec["repo"],
        "license": spec["license"],
        "format": spec["format"],
        "sizeBytes": size_bytes,
        "sha256": actual,
    }
    save_manifest(manifest_path, manifest)
    print(f"[ok] {spec['filename']} ({size_bytes / (1024 * 1024):.1f} MiB) sha256={actual}")


def main(argv: list[str]) -> int:
    raw = argv[1:] if len(argv) > 1 else ["birefnet"]
    requested = list(MODELS.keys()) if "all" in raw else raw
    for key in requested:
        if key not in MODELS:
            print(f"Modelo desconhecido: {key}. Opcoes: all, {', '.join(MODELS)}", file=sys.stderr)
            return 2
        fetch_model(key, DEFAULT_WEIGHTS_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
