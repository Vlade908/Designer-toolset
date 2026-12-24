#!/usr/bin/env python3
"""Publica os binarios pinados do onnxruntime-web (.wasm e .mjs) em bucket S3/R2.

Motivo: `ort-wasm-simd-threaded.asyncify.wasm` (~27.42 MiB) excede o limite de
25 MiB por arquivo de provedores estaticos como Cloudflare Pages.

Este script roda no HOST/CI (fora dos containers). Credenciais nunca sao
hardcoded: utiliza as variaveis padrao `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY` e opcionalmente `R2_ENDPOINT_URL`/`S3_ENDPOINT_URL`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
ORT_PKG_DIR = REPO_ROOT / "apps" / "web" / "node_modules" / "onnxruntime-web"
CACHE_CONTROL_IMMUTABLE = "public, max-age=31536000, immutable"
CORP_HEADER_VALUE = "cross-origin"

TARGETS: tuple[tuple[str, str], ...] = (
    ("ort-wasm-simd-threaded.asyncify.wasm", "application/wasm"),
    ("ort-wasm-simd-threaded.asyncify.mjs", "text/javascript; charset=utf-8"),
)


def compute_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def read_installed_ort_version(pkg_dir: Path) -> str:
    pkg_json = pkg_dir / "package.json"
    if not pkg_json.is_file():
        raise FileNotFoundError(
            f"onnxruntime-web nao encontrado em {pkg_dir}. Rode `npm ci` em apps/web primeiro."
        )
    data = json.loads(pkg_json.read_text(encoding="utf-8"))
    version = str(data.get("version", "")).strip()
    if not version:
        raise ValueError(f"Campo 'version' ausente em {pkg_json}")
    return version


def build_cors_configuration(origins: list[str]) -> dict[str, Any]:
    return {
        "CORSRules": [
            {
                "AllowedOrigins": origins,
                "AllowedMethods": ["GET", "HEAD"],
                "AllowedHeaders": ["Range", "If-None-Match"],
                "ExposeHeaders": ["ETag", "Content-Length", "Content-Type"],
                "MaxAgeSeconds": 86400,
            }
        ]
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Publica binarios .wasm/.mjs do onnxruntime-web em bucket S3/R2 com cache imutavel."
    )
    parser.add_argument("--bucket", required=True, help="Nome do bucket S3/R2 de destino.")
    parser.add_argument(
        "--endpoint-url",
        default=os.environ.get("R2_ENDPOINT_URL") or os.environ.get("S3_ENDPOINT_URL"),
        help="Endpoint S3/R2 (ex.: https://<account>.r2.cloudflarestorage.com).",
    )
    parser.add_argument(
        "--region",
        default=os.environ.get("AWS_REGION", "auto"),
        help="Regiao do bucket (padrao: auto para Cloudflare R2).",
    )
    parser.add_argument(
        "--prefix",
        default="ort",
        help="Prefixo de chave no bucket (padrao: ort -> ort/<versao>/<arquivo>).",
    )
    parser.add_argument(
        "--expected-version",
        default="1.31.1",
        help="Versao esperada do onnxruntime-web (use '' para desativar checagem).",
    )
    parser.add_argument(
        "--public-base-url",
        default=None,
        help="URL publica do bucket/CDN para imprimir VITE_ORT_WASM_BASE_URL exata.",
    )
    parser.add_argument(
        "--apply-cors",
        action="store_true",
        help="Aplica regra CORS (GET/HEAD) no bucket para os --cors-origin informados.",
    )
    parser.add_argument(
        "--cors-origin",
        action="append",
        default=[],
        help="Origem permitida no CORS (repetivel, ex.: https://app.staging.example.com).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Valida arquivos, hashes SHA-256, headers e CORS sem enviar nada pela rede.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    version = read_installed_ort_version(ORT_PKG_DIR)

    if args.expected_version and version != args.expected_version:
        print(
            f"ERRO: versao instalada ({version}) difere de --expected-version ({args.expected_version}).",
            file=sys.stderr,
        )
        return 1

    dist_dir = ORT_PKG_DIR / "dist"
    prefix = args.prefix.strip("/")
    key_base = f"{prefix}/{version}" if prefix else version

    artifacts: list[dict[str, Any]] = []
    for filename, content_type in TARGETS:
        path = dist_dir / filename
        if not path.is_file():
            print(f"ERRO: arquivo ausente: {path}", file=sys.stderr)
            return 1
        size_bytes = path.stat().st_size
        sha256 = compute_sha256(path)
        artifacts.append(
            {
                "path": path,
                "key": f"{key_base}/{filename}",
                "content_type": content_type,
                "size_bytes": size_bytes,
                "sha256": sha256,
            }
        )

    if args.apply_cors and not args.cors_origin:
        print("ERRO: --apply-cors exige ao menos um --cors-origin explicito.", file=sys.stderr)
        return 1

    cors_config = build_cors_configuration(args.cors_origin) if args.apply_cors else None

    print(f"onnxruntime-web version: {version}")
    print(f"bucket: {args.bucket} (region={args.region}, endpoint={args.endpoint_url or 'aws-default'})")
    print(f"cache-control: {CACHE_CONTROL_IMMUTABLE}")
    print(f"corp-header (configure no edge/R2 Transform Rule): Cross-Origin-Resource-Policy: {CORP_HEADER_VALUE}")
    print()

    for item in artifacts:
        mib = item["size_bytes"] / (1024 * 1024)
        print(f"- key: {item['key']}")
        print(f"  size: {item['size_bytes']} bytes ({mib:.2f} MiB)")
        print(f"  content-type: {item['content_type']}")
        print(f"  sha256: {item['sha256']}")

    if cors_config is not None:
        print()
        print("CORS configuration:")
        print(json.dumps(cors_config, indent=2))

    if args.public_base_url:
        pub = args.public_base_url.rstrip("/")
        print()
        print(f"VITE_ORT_WASM_BASE_URL={pub}/{key_base}/")

    if args.dry_run:
        print()
        print("DRY_RUN_OK: nenhum objeto foi enviado.")
        return 0

    try:
        import boto3  # type: ignore[import-untyped]
    except ImportError:
        print("ERRO: boto3 nao instalado. Instale `boto3` ou use --dry-run.", file=sys.stderr)
        return 1

    client = boto3.client(
        "s3",
        endpoint_url=args.endpoint_url,
        region_name=args.region,
    )

    for item in artifacts:
        extra_args = {
            "ContentType": item["content_type"],
            "CacheControl": CACHE_CONTROL_IMMUTABLE,
            "Metadata": {
                "sha256": item["sha256"],
                "ort-version": version,
            },
        }
        print(f"Uploading {item['key']}...")
        client.upload_file(str(item["path"]), args.bucket, item["key"], ExtraArgs=extra_args)

    if cors_config is not None:
        print(f"Applying CORS rules to bucket '{args.bucket}'...")
        client.put_bucket_cors(Bucket=args.bucket, CORSConfiguration=cors_config)

    print("PUBLISH_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
