# ARCHITECTURE_SNAPSHOT.md — Snapshot Compacto de Arquitetura

> Resumo denso e versionado da arquitetura do **Graphic Designer Essential Tools (`gdet`)**. Use como mapa rápido antes de ler [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) e os ADRs em [`docs/adrs/`](../docs/adrs/).

## 1. Topologia Lógica

```text
Browser (apps/web: Vite + React + TS + Tailwind + CanvasEngine fora do React)
   │  ├─ [Fase 1–3 padrão | Fallback sempre] HTTPS + SSE (Last-Event-ID)
   │  └─ [Fase 4 opcional] Local-First WebGPU (onnxruntime-web + OPFS)
   ▼
Rust Gateway (apps/gateway-rust: Axum + Tokio + Tower)
   │  • Auth/Sessão, Rate Limit, Entitlements & Ledger Atômico
   │  • Validação magic bytes + teto pixels + re-encoding limpo (strip EXIF/GPS/XMP)
   │  • Storage Efêmero S3-compatível (MinIO local / R2 ou S3 prod, TTL 30 min)
   │  • Fila Redis Streams (ou NATS JetStream): jobs:priority & jobs:standard (WFQ 4:1)
   ▼
Python Worker Isolado (apps/worker-python: non-root, RO rootfs, ZERO egress)
   • Consome apenas artefatos sanitizados; pesos SHA-256 verificados em startup
   • BiRefNet (MIT) | Real-ESRGAN (BSD-3) / SwinIR (Apache-2.0) | LaMa (Apache-2.0)
   • Salva máscara alpha / tiles / patch ROI no storage efêmero + publica eventos
```

## 2. Modelos de IA e Estratégia de Runtime

| Operação API | Modelo Padrão | Licença | Estratégia | Runtime MVP | WebGPU Fase 4 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `remove_bg` | `BiRefNet` | MIT | Máscara alpha não destrutiva | Python Worker | `BiRefNet-lite` WebGPU-patched FP16 (`onnxruntime-web`, OPFS + SHA-256, `117.50 MiB`, `<= 7` buffers/shader, fallback direto p/ server) |
| `upscale` | `Real-ESRGAN` (`x4plus`) / `SwinIR` (opc.) | BSD-3 / Apache-2.0 | Tiling `512px` + overlap `32px` + feather | Python Worker | Desativado por padrão (fallback server) |
| `inpaint` | `LaMa` (`big-lama`) | Apache-2.0 | ROI Crop-and-Composite (`padding=128px`) -> `patch` layer | Python Worker | ROI pequeno experimental (opt-in) |
| *(proibido)* | `BRIA RMBG 1.4/2.0` | CC-BY-NC 4.0 | **Proibido** (incompatível com SaaS) | — | — |

- **Rust `ort`:** Pós-processamento determinístico, blending de tiles/alpha e modelos ONNX leves/estáveis.
- **Python:** Inferência GPU/FP16 pesada, TensorRT/ONNX-GPU e gestão fina de VRAM.

## 3. Endpoints `/api/v1`

| Método e Rota | Propósito | Regras-Chave |
| :--- | :--- | :--- |
| `GET /api/v1/entitlements/me` | Tier atual, saldo, limites configurados e features | Fonte única de verdade para UI; emite sessão `HttpOnly` fora de `local` |
| `POST /api/v1/auth/session` | Cria sessão anônima assinada (`HttpOnly`) ou conta local | Cookie `gdet_session` assinado via HMAC-SHA256 |
| `GET /api/v1/billing/plans` | Catálogo público de planos e preços configurados | Sem hardcode; lido de `tiers.*.json` / Postgres `plans` |
| `POST /api/v1/billing/checkout` | Inicia sessão de checkout (`mock` \| `stripe`) | Exige `Idempotency-Key` e identidade válida |
| `POST /api/v1/billing/portal` | Gera URL de gerenciamento de assinatura | Usa `provider_customer_id` ativo |
| `POST /api/v1/billing/webhooks/{provider}` | Receptor assinado e idempotente (`mock` \| `stripe`) | Verifica HMAC anti-replay (`<= 300s`), `256 KiB` máx., dedup SQL |
| `GET /api/v1/usage/history` | Histórico paginado de consumo do próprio `subject` | Anti-IDOR; zero dados de imagem |
| `POST /api/v1/assets/upload` | Upload streaming + sanitização + proxy | Magic bytes, teto MP/MB, strip EXIF/GPS |
| `POST /api/v1/jobs` | Enfileira job e reserva cota no ledger | `Idempotency-Key` obrigatório; `202 Accepted`; `ownershipAttestation` p/ `inpaint` |
| `GET /api/v1/jobs/{jobId}` | Hidratação após troca de aba/bloqueio | Verifica `owner_subject` (anti-IDOR) |
| `DELETE /api/v1/jobs/{jobId}` | Cancelamento do job com estorno automático | Sinaliza `job:cancel:{jobId}` e converte `reserved -> refunded` |
| `GET /api/v1/jobs/{jobId}/events` | Stream SSE de progresso/resultado | Reconexão via `Last-Event-ID`; eventos `queued`/`started`/`progress`/`completed`/`failed` |
| `GET /api/v1/assets/{assetId}` | Download autorizado / URL assinada curta | `Cache-Control: private, no-store`, `nosniff` |
| `DELETE /api/v1/assets/{assetId}` | Descarte imediato pelo usuário (LGPD) | Remove original, proxy e derivados do dono |

## 4. Schema Imutável de Documento (`schemaVersion: "1.0"`)

- `Document`: `{ schemaVersion, id, canvas: { width, height, colorSpace: "srgb", dpi }, activeLayerId, layers: Layer[], assets: Record<AssetId, AssetRef>, historyCursor }`
- `Layer`: `{ id, type: "raster"|"mask"|"patch"|"text"|"adjustment", name, visible, locked, opacity, blendMode, transform: { a, b, c, d, tx, ty }, offset: { x, y }, boundingBox: { width, height }, assetId, maskLayerId?, provenance?: { jobId, model, modelVersion, executionMode } }`
- `AssetRef`: `{ id, mimeType, width, height, sha256, storage: "ephemeral_remote"|"local_opfs"|"memory", expiresAt? }`

## 5. SaaS Freemium & Ledger (Configuração Externa)

| Tier | Cota Ref. | Entrada Máx. | Upscale Máx. | Fila |
| :--- | :--- | :--- | :--- | :--- |
| `free` | 15 jobs/dia (server) | 12 MP / 15 MB | 2x (4x até 16 MP) | `jobs:standard` |
| `pro` | 600 jobs/mês | 36 MP / 50 MB | 2x / 4x até 64 MP | `jobs:priority` |
| `studio` *(futuro)* | Custom / equipe | Configurável | Configurável + lotes | `jobs:priority` |

- **Ledger:** `reserved -> committed` (apenas em `job.completed`) | `reserved -> refunded` (qualquer falha/timeout).
- **Scheduler:** *Weighted Fair Queuing* `4:1` (`jobs:priority` : `jobs:standard`).

## 6. Mobile & Hardware Modesto

- Default `"server"` quando `!navigator.gpu`, `deviceMemory < 4`, mobile/viewport reduzido ou falha/OOM/TDR local.
- Proxy em memória: máx. `1280px` (mobile/baixa RAM) e `2048px` (desktop). Coordenadas normalizadas `0.0..1.0`.
- Touch UX: pinch-to-zoom, pan 2 dedos, pincel 1 dedo com offset visual / lupa (*loupe*).

## 7. Índice de ADRs

- `ADR-0001`: Gateway Rust + Worker Python isolado
- `ADR-0002`: Estratégia híbrida WebGPU e ONNX (Rust `ort` vs Python vs Browser)
- `ADR-0003`: Schema imutável de documento em camadas
- `ADR-0004`: Seleção de modelos open-source e licenças permissivas
- `ADR-0005`: Storage efêmero (TTL 30 min) e streaming de jobs via SSE
- `ADR-0006`: Modelo SaaS Freemium, ledger atômico e prioridade de fila
- `ADR-0007`: Experiência mobile-first, proxy canvas e hardware modesto
