# Roadmap e Plano de Implementação Faseado — `gdet`

> Quebra em fases pequenas, testáveis e entregáveis do **Graphic Designer Essential Tools (`gdet`)**. Cada fase termina em um marco verificável sem exigir código especulativo de fases futuras.

---

## Visão Geral das Fases

```mermaid
flowchart LR
    F0["Fase 0: Fundação, Governança & PoC"] --> F1["Fase 1: Upload + Remove BG"]
    F1 --> F2["Fase 2: Upscale Tiled + Prioridade"]
    F2 --> F3["Fase 3: Inpainting ROI + Mobile UX"]
    F3 --> F4["Fase 4: WebGPU Local-First & Billing SaaS"]
    F4 --> F5["Fase 5: Editor Multicamada Estilo Photoshop"]
```

---

## Fase 0 — Fundação, Governança e PoC Técnica *(Concluída — mergeada na `main`)*

**Objetivo:** Estabelecer o esqueleto do monorepo, contratos compartilhados, ambiente local reprodutível, ledger atômico base e validação de segurança/GPU antes das features de produto.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **0.1 Monorepo & Docker Compose local** | Governança atual | `infra/docker-compose.yml`, `.env.example`, `apps/gateway-rust`, `apps/worker-python`, `apps/web` | `docker compose -f infra/docker-compose.yml up` sobe gateway, worker stub, redis e rustfs saudáveis sem segredos commitados. | Concluído |
| **0.2 Contratos OpenAPI / JSON Schema + i18n base** | 0.1 | `packages/contracts/`, `apps/web/src/i18n/` | Schemas de `/api/v1` e `Document` (`schemaVersion: "1.0"`) validados; checagem automática de zero strings hardcoded ativa. | Concluído |
| **0.3 Pipeline de CI (CPU/Stub) + SecOps** | 0.1 | `.github/workflows/ci.yml` | PR roda `clippy`, `ruff`, `mypy`, `tsc`, testes, `cargo audit/deny`, `pip-audit`, `npm audit` e Gitleaks. | Concluído (base sem GPU; SecOps pendente) |
| **0.4 PoC do sanitizador Rust + Storage TTL** | 0.1 | `apps/gateway-rust/src/domain/sanitizer.rs`, `adapters/storage.rs` | Upload streaming bloqueia *image bomb*, remove 100% EXIF/GPS, gera proxy e descarta no RustFS. | Concluído |
| **0.5 PoC do Ledger Atômico + Entitlements Config** | 0.1 | `apps/gateway-rust/src/domain/ledger.rs`, `infra/config/tiers.local.json` | Teste concorrente com 10 chamadas e cota=1 reserva exatamente 1 job; `Idempotency-Key` evita duplicidade; falha estorna. | Concluído |
| **0.6 PoC isolada de VRAM (GPU fora do CI)** | 0.1 | `apps/worker-python/` | Benchmark inicial p50/p95/VRAM de `BiRefNet` FP16 ONNX registrado com hash SHA-256. | Em andamento (Fase 1) |

---

## Fase 1 — MVP Vertical: Upload Sanitizado + Remoção de Fundo (`BiRefNet`) *(Concluída — mergeada na `main`)*

**Objetivo:** Entregar o primeiro fluxo completo ponta a ponta em produção/staging (desktop e mobile) com camadas imutáveis, SSE resiliente e descarte imediato.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **1.1 Upload streaming + proxy + `DELETE` LGPD + Export PNG** | 0.4 | `apps/gateway-rust/src/http/assets.rs`, `domain/sanitizer.rs` | `POST /assets/upload`, `GET /assets/{id}`, `GET /assets/{id}/export?maskAssetId=...` (anti-IDOR) e `DELETE /assets/{id}` funcionando. | Concluído |
| **1.2 Worker `remove_bg` com `BiRefNet` ONNX FP16 (MIT)** | 0.6 | `apps/worker-python/src/gdet_worker/engines/birefnet_engine.py`, `Dockerfile.gpu`, `infra/docker-compose.gpu.yml` | Gera máscara alpha não destrutiva preservando dimensões; SHA-256 verificado no startup; modo `stub` espelha contrato no CI; egress zero. (`511 ms` warm na RTX 4060 Ti.) | Concluído |
| **1.3 Fila Redis Streams + SSE + Timeout Sweeper** | 0.5, 1.1 | `apps/gateway-rust/src/http/jobs.rs`, `adapters/queue.rs` | Eventos `queued/started/progress/completed/failed/cancelled`, replay `Last-Event-ID`, registro do asset de resultado e estorno em timeout. | Concluído |
| **1.4 `CanvasEngine` v1 (Proxy + Máscara + Comparador)** | 0.2, 1.1 | `apps/web/src/canvas/`, `src/components/CanvasStage.tsx` | Proxy `1280px`/`2048px`; composição não destrutiva da máscara alpha; fundo xadrez/escuro/claro; Antes/Depois/Comparar; download PNG transparente. | Concluído |
| **1.5 Persistência temporária móvel & UI utilitária** | 1.3, 1.4 | `apps/web/src/api/`, `src/App.tsx` | `asset`, `result` e `jobId` sobrevivem a reload; tema escuro/claro alto contraste; botão **Descartar agora**. | Concluído |

---

## Fase 2 — Upscale de Imagens com Tiling + Router LRU-1 *(Concluída — mergeada na `main`)*

**Objetivo:** Adicionar Super Resolution (`2x` e `4x`) com `Real-ESRGAN` FP16 (`BSD-3-Clause`), tiling com overlap/blending Hann sem emendas e proteção contra OOM em GPU de 8 GB.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **2.1 Motor de *tiling* com overlap + janela Hann 2D** | 0.6, 1.2 | `apps/worker-python/src/gdet_worker/tiling.py` | `tile_size=256`, `tile_overlap=32`, blending raised-cosine sem emendas (`erro <= 1/255` em constante) e progresso real por tile via SSE. | Concluído |
| **2.2 `RealEsrganEngine` FP16 + `MultiModelRouter` LRU-1** | 2.1 | `apps/worker-python/src/gdet_worker/engines/realesrgan_engine.py`, `router.py` | Upscale `2x`/`4x` preservando canal alpha; SHA-256 verificado; evicção LRU-1 em 8 GB VRAM (`265.8 ms/tile`). | Concluído |
| **2.3 Validação de teto por tier + rota `/proxy`** | 1.3 | `apps/gateway-rust/src/http/jobs.rs`, `assets.rs`, `domain/sanitizer.rs` | Gateway rejeita `scaleFactor` inválido e saída acima de `maxUpscaleOutputMegapixels` antes da reserva no ledger; preview via `/proxy?maxEdge=1600`. | Concluído |
| **2.4 UI de Upscale + Comparação Antes/Depois/Split** | 2.2, 2.3 | `apps/web/src/components/CanvasStage.tsx`, `src/App.tsx` | UI lê fatores/teto de `/entitlements/me`, exibe resolução estimada, compara proxy antes/depois/split e oferece download full-res. | Concluído |

---

## Fase 3 — Remoção de Objetos / Limpeza (Inpainting ROI) + Touch UX *(Concluída — mergeada na `main`)*

**Objetivo:** Completar o MVP das 3 ferramentas com `LaMa` (`Apache-2.0`), recorte ROI + feathering não destrutivo (`patch` layer), validação de cobertura de máscara por tier, pincel/lupa touch e pré-visualização circular estilo Photoshop no canvas.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **3.1 Motor de máscara + Touch UX com Lupa (*Loupe*) + Cursor** | 1.4 | `apps/web/src/canvas/CanvasEngine.ts`, `src/components/CanvasStage.tsx` | Pincel, borracha, tamanho, undo/redo, 2 dedos pinch/pan, lupa `1.8×` e anel circular duplo escalado por zoom; exporta PNG + ROI `[0..1]`. | Concluído |
| **3.2 Worker `inpaint` com `LaMa` ROI + Router LRU-1 (3 modelos)** | 0.6, 2.2 | `apps/worker-python/src/gdet_worker/engines/lama_engine.py`, `main.py` | ROI bounding box + `padding=128px`, alinhado 8px, inferência `512×512`, feathering gaussiano -> `patch` layer; SHA-256 verificado. (`259.2 ms` warm na RTX 4060 Ti.) | Concluído |
| **3.3 Validação de máscara por tier + rota `/composite`** | 3.2 | `apps/gateway-rust/src/domain/sanitizer.rs`, `http/jobs.rs`, `http/assets.rs` | `ownershipAttestation` obrigatório; máscara vazia ou acima de `maxInpaintMaskCoveragePercent` rejeitada antes do ledger; export full-res via `/composite`. | Concluído |
| **3.4 Auditoria Pré-Lançamento (DAST + Fuzz + E2E Mobile)** | 3.1–3.3 | `tests/`, `docs/SECURITY.md` | ZAP baseline sem achados altos, `cargo-fuzz` limpo, E2E Playwright verde em desktop e mobile, *kill switch* de tier `free` testado. | Pendente |

---

## Fase 4 — Persistência SaaS, Billing & WebGPU Local-First Progressivo

**Objetivo:** Tornar o ledger/sessões/billing duráveis em PostgreSQL 16 (Fase 4.1) e reduzir custo de GPU em servidor via processamento local opcional em desktops capazes (Fase 4.2).

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status / Risco |
| :--- | :--- | :--- | :--- | :--- |
| **4.1 Persistência PostgreSQL 16, Ledger Durável, Sessões e Billing (`mock` + `stripe`)** | 0.5, 2.3 | `apps/gateway-rust/migrations/`, `src/adapters/db.rs`, `src/adapters/billing.rs`, `src/http/billing.rs`, `infra/docker-compose.yml`, `.github/workflows/ci.yml` | Migrações `sqlx`, `LedgerStore`/`BillingStore`/`SessionStore`, cookie assinado `HttpOnly`, webhooks HMAC anti-replay/idempotentes, `FREE_TIER_PAUSED`, sweeper de órfãos e testes de integração Postgres no CI. | Concluído (mergeado na `main`) |
| **4.1b UI de Planos, Sessão/Conta & Histórico de Consumo** | 4.1 | `apps/web/src/api/client.ts`, `src/components/BillingModal.tsx`, `src/App.tsx`, `src/i18n/pt-BR.ts` | Modal responsivo com `/billing/plans`, `/billing/checkout` (`Idempotency-Key`), `/billing/portal`, `/auth/session`, `/usage/history` paginado, banner `freeTierPaused` e `credentials: "include"` em todos os `fetch()` / SSE. | Concluído (mergeado na `main`) |
| **4.2 Detector Heurístico + Runtime `local_webgpu` & `BiRefNet-lite` OPFS** | 1.4 | `apps/web/src/runtime/` | `BiRefNet-lite` WebGPU-patched FP16 (`wonfy/BiRefNet_lite-ONNX-webgpu`, `MIT`, `117.50 MiB`, `<= 7` storage buffers/shader, SHA-256 fixado) em chunk lazy via Web Worker, opt-in + cache OPFS, upload lazy local-first e fallback direto para Nuvem · GPU (sem WASM CPU). | Implementado (`feat/phase-4-2-webgpu-local-first`) |
| **4.3 Avaliação de Rust `ort` para pós-processamento** | 2.1, 4.2 | `apps/gateway-rust/` ou `crates/imgproc/` | Benchmark comparativo (CPU/latência) de blending de tiles/alpha em Rust vs. Python; adotar apenas se ganho medido justificar. | Médio |
| **4.4 Processamento em Lote (Batch) para `pro`/`studio`** | 4.1 | `apps/gateway-rust/`, `apps/web/` | Submissão controlada de múltiplos arquivos respeitando concorrência e cota atômica do ledger. | Médio |

---

## Fase 5 — Evolução para Editor de Composição em Camadas (Estilo Photoshop)

**Objetivo:** Expandir o mesmo schema `Document` (`schemaVersion: "1.0"`) e `CanvasEngine` para composição profissional multicamada sem reescrever o backend de IA.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Risco Técnico |
| :--- | :--- | :--- | :--- | :--- |
| **5.1 Painel de Camadas & Composição Completa** | 1.4, 3.2 | `apps/web/src/canvas/compositor.ts`, `src/document/` | Reordenação, visibilidade, opacidade, `blendMode` (`normal`, `multiply`, `screen`, `overlay` etc.) e transformação afim em tempo real. | Médio (performance de blend modes em várias camadas mobile). |
| **5.2 Camadas de Texto e Ajustes Não Destrutivos** | 5.1 | `apps/web/src/document/`, `src/canvas/` | Uso nativo dos tipos `text` e `adjustment` já previstos no schema (`exposure`, `contrast`, `saturation`, fontes web). | Médio (renderização consistente entre canvas e exportação final). |
| **5.3 Histórico Avançado & Projeto Local/Nuvem (`studio`)** | 5.1, 4.4 | `apps/web/src/document/history.ts`, `apps/gateway-rust/` | Undo/redo em árvore/pilha com compactação, exportação de projeto `.gdet` (JSON + assets) e opção opt-in de salvamento persistente para planos pagos. | Médio (mudança de modelo de privacidade: persistência **estritamente opt-in**). |
