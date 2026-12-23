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

## Fase 0 — Fundação, Governança e PoC Técnica *(Concluída — `0f4a5b5`)*

**Objetivo:** Estabelecer o esqueleto do monorepo, contratos compartilhados, ambiente local reprodutível, ledger atômico base e validação de segurança/GPU antes das features de produto.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **0.1 Monorepo & Docker Compose local** | Governança atual | `infra/docker-compose.yml`, `.env.example`, `apps/gateway-rust`, `apps/worker-python`, `apps/web` | `docker compose -f infra/docker-compose.yml up` sobe gateway, worker stub, redis e rustfs saudáveis sem segredos commitados. | Concluído |
| **0.2 Contratos OpenAPI / JSON Schema + i18n base** | 0.1 | `packages/contracts/`, `apps/web/src/i18n/` | Schemas de `/api/v1` e `Document` (`schemaVersion: "1.0"`) validados; checagem automática de zero strings hardcoded ativa. | Concluído |
| **0.3 Pipeline de CI (CPU/Stub) + SecOps** | 0.1 | `.github/workflows/ci.yml` | PR roda `clippy`, `ruff`, `mypy`, `tsc`, testes, `cargo audit/deny`, `pip-audit`, `npm audit` e Gitleaks. | Pendente (remoto) |
| **0.4 PoC do sanitizador Rust + Storage TTL** | 0.1 | `apps/gateway-rust/src/domain/sanitizer.rs`, `adapters/storage.rs` | Upload streaming bloqueia *image bomb*, remove 100% EXIF/GPS, gera proxy e descarta no RustFS. | Concluído |
| **0.5 PoC do Ledger Atômico + Entitlements Config** | 0.1 | `apps/gateway-rust/src/domain/ledger.rs`, `infra/config/tiers.local.json` | Teste concorrente com 10 chamadas e cota=1 reserva exatamente 1 job; `Idempotency-Key` evita duplicidade; falha estorna. | Concluído |
| **0.6 PoC isolada de VRAM (GPU fora do CI)** | 0.1 | `apps/worker-python/` | Benchmark inicial p50/p95/VRAM de `BiRefNet` FP16 ONNX registrado com hash SHA-256. | Em andamento (Fase 1) |

---

## Fase 1 — MVP Vertical: Upload Sanitizado + Remoção de Fundo (`BiRefNet`) *(Em implementação — `feat/phase-1-remove-bg`)*

**Objetivo:** Entregar o primeiro fluxo completo ponta a ponta em produção/staging (desktop e mobile) com camadas imutáveis, SSE resiliente e descarte imediato.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Status |
| :--- | :--- | :--- | :--- | :--- |
| **1.1 Upload streaming + proxy + `DELETE` LGPD + Export PNG** | 0.4 | `apps/gateway-rust/src/http/assets.rs`, `domain/sanitizer.rs` | `POST /assets/upload`, `GET /assets/{id}`, `GET /assets/{id}/export?maskAssetId=...` (anti-IDOR) e `DELETE /assets/{id}` funcionando. | Implementado |
| **1.2 Worker `remove_bg` com `BiRefNet` ONNX FP16 (MIT)** | 0.6 | `apps/worker-python/src/gdet_worker/engines/birefnet_engine.py`, `Dockerfile.gpu`, `infra/docker-compose.gpu.yml` | Gera máscara alpha não destrutiva preservando dimensões; SHA-256 verificado no startup; modo `stub` espelha contrato no CI; egress zero. | Implementado |
| **1.3 Fila Redis Streams + SSE + Timeout Sweeper** | 0.5, 1.1 | `apps/gateway-rust/src/http/jobs.rs`, `adapters/queue.rs` | Eventos `queued/started/progress/completed/failed/cancelled`, replay `Last-Event-ID`, registro do asset de resultado e estorno em timeout. | Implementado |
| **1.4 `CanvasEngine` v1 (Proxy + Máscara + Comparador)** | 0.2, 1.1 | `apps/web/src/canvas/`, `src/components/CanvasStage.tsx` | Proxy `1280px`/`2048px`; composição não destrutiva da máscara alpha; fundo xadrez/escuro/claro; Antes/Depois/Comparar; download PNG transparente. | Implementado |
| **1.5 Persistência temporária móvel & UI utilitária** | 1.3, 1.4 | `apps/web/src/api/`, `src/App.tsx` | `asset`, `result` e `jobId` sobrevivem a reload; tema escuro/claro alto contraste; botão **Descartar agora**. | Implementado |

---

## Fase 2 — Upscale de Imagens com Tiling + Filas Priority/Standard

**Objetivo:** Adicionar Super Resolution (`2x` e `4x`) com proteção contra OOM/emendas e ativar a separação WFQ de filas para sustentabilidade SaaS.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Risco Técnico |
| :--- | :--- | :--- | :--- | :--- |
| **2.1 Motor de *tiling* com overlap + feathering** | 0.6, 1.2 | `apps/worker-python/src/gdet_worker/tiling.py` | `tile_size=512`, `tile_overlap=32`, blending linear/cosseno; teste automatizado confirma ausência de *seams* e progresso real por tile via SSE. | Médio (artefatos de cor/brilho nas junções de tiles). |
| **2.2 Integração `Real-ESRGAN` (padrão) e `SwinIR` (opc.)** | 2.1 | `apps/worker-python/src/gdet_worker/engines/upscale.py` | Upscale `2x`/`4x` respeita teto de megapixels de saída do tier (`entitlements/me`); falha `CUDA OOM` estorna cota automaticamente. | Alto (latência elevada em 4x no `SwinIR` em GPU modesta). |
| **2.3 Scheduler WFQ (`jobs:priority` : `jobs:standard`)** | 1.3 | `apps/gateway-rust/src/adapters/queue.rs`, `apps/worker-python/src/gdet_worker/scheduler.py` | Proporção configurável `4:1`; teste de carga prova baixa latência para `priority` sob pico de `standard` sem *starvation*. | Médio (coordenação multi-worker). |
| **2.4 UI de Upscale + Limites dinâmicos de tier** | 2.2, 2.3 | `apps/web/src/components/tools/upscale/` | UI lê `allowedUpscaleFactors` e `maxUpscaleOutputMegapixels` de `/entitlements/me`; exibe estimativa de tamanho final e progresso por tiles. | Baixo. |

---

## Fase 3 — Remoção de Objetos / Limpeza (Inpainting ROI) + Touch UX Avançado

**Objetivo:** Completar o MVP das 3 ferramentas com recorte ROI não destrutivo (`LaMa`), experiência de pintura excelente em celulares e blindagem legal completa.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Risco Técnico |
| :--- | :--- | :--- | :--- | :--- |
| **3.1 Motor de máscara + Touch UX com Lupa (*Loupe*)** | 1.4 | `apps/web/src/canvas/brush.ts`, `touch.ts` | Pincel 1 dedo, pinch-to-zoom e pan 2 dedos; lupa deslocada acima do dedo; saída em coordenadas normalizadas `[0.0, 1.0]` e PNG binário. | Alto (precisão de gestos multi-touch em iOS Safari/Android Chrome). |
| **3.2 Worker `inpaint` com `LaMa` ROI Crop-and-Composite** | 0.6, 1.3 | `apps/worker-python/src/gdet_worker/engines/lama.py` | Recorta bounding box + `padding=128px`, alinha múltiplo de 8, devolve apenas camada `patch` com `offset` e `boundingBox`; pixels externos 100% intactos. | Médio (bordas visíveis em máscaras muito próximas à margem). |
| **3.3 `ownershipAttestation` e Rate-Limit Reforçado** | 3.2 | `apps/gateway-rust/src/http/jobs.rs`, `apps/web/src/components/legal/` | API retorna `422` se `ownershipAttestation != true`; UI enquadra como "Remoção de Objetos / Limpeza (Inpainting)"; Termos e aviso LGPD publicados. | Baixo (alto impacto jurídico se negligenciado). |
| **3.4 Auditoria Pré-Lançamento (DAST + Fuzz + E2E Mobile)** | 3.1–3.3 | `tests/`, `docs/SECURITY.md` | ZAP baseline sem achados altos, `cargo-fuzz` limpo, E2E Playwright verde em desktop e mobile, *kill switch* de tier `free` testado. | Médio. |

---

## Fase 4 — WebGPU Local-First Progressivo & Billing SaaS Freemium

**Objetivo:** Reduzir drasticamente custo de GPU em servidor via processamento local opcional em desktops capazes e ativar monetização sustentável (`pro`).

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Risco Técnico |
| :--- | :--- | :--- | :--- | :--- |
| **4.1 Detector Heurístico + Runtime `local_webgpu`** | 1.4 | `apps/web/src/runtime/` | Fallback automático/silencioso para `"server"` quando `!navigator.gpu`, `deviceMemory < 4`, mobile ou erro/OOM/TDR; seletor manual disponível em desktop compatível. | Alto (fragmentação de drivers WebGPU e GPU TDR no Windows). |
| **4.2 `BiRefNet-lite` ONNX + Cache OPFS** | 4.1 | `apps/web/src/runtime/webgpu/` | Download progressivo sob demanda com verificação de hash e cache OPFS; execução sem custo de servidor em desktops compatíveis. | Alto (tamanho do modelo/tempo de *cold start* e RAM no Safari). |
| **4.3 Avaliação de Rust `ort` para pós-processamento** | 2.1, 4.1 | `apps/gateway-rust/` ou `crates/imgproc/` | Benchmark comparativo (CPU/latência) de blending de tiles/alpha em Rust vs. Python; adotar apenas se ganho medido justificar. | Médio. |
| **4.4 Integração de Autenticação & Billing SaaS (`pro`)** | 0.5, 2.3 | `apps/gateway-rust/src/adapters/billing*`, `auth*` | Checkout, webhooks idempotentes, upgrade/downgrade automático do tier no ledger e ativação imediata da fila `jobs:priority`. | Médio (conformidade de gateway de pagamento com política de inpainting). |
| **4.5 Processamento em Lote (Batch) para `pro`** | 4.4 | `apps/gateway-rust/`, `apps/web/` | Submissão controlada de múltiplos arquivos respeitando concorrência e cota atômica do ledger. | Médio. |

---

## Fase 5 — Evolução para Editor de Composição em Camadas (Estilo Photoshop)

**Objetivo:** Expandir o mesmo schema `Document` (`schemaVersion: "1.0"`) e `CanvasEngine` para composição profissional multicamada sem reescrever o backend de IA.

| Tarefa | Dependências | Arquivos/Módulos Impactados | Critério de Aceite | Risco Técnico |
| :--- | :--- | :--- | :--- | :--- |
| **5.1 Painel de Camadas & Composição Completa** | 1.4, 3.2 | `apps/web/src/canvas/compositor.ts`, `src/document/` | Reordenação, visibilidade, opacidade, `blendMode` (`normal`, `multiply`, `screen`, `overlay` etc.) e transformação afim em tempo real. | Médio (performance de blend modes em várias camadas mobile). |
| **5.2 Camadas de Texto e Ajustes Não Destrutivos** | 5.1 | `apps/web/src/document/`, `src/canvas/` | Uso nativo dos tipos `text` e `adjustment` já previstos no schema (`exposure`, `contrast`, `saturation`, fontes web). | Médio (renderização consistente entre canvas e exportação final). |
| **5.3 Histórico Avançado & Projeto Local/Nuvem (`studio`)** | 5.1, 4.4 | `apps/web/src/document/history.ts`, `apps/gateway-rust/` | Undo/redo em árvore/pilha com compactação, exportação de projeto `.gdet` (JSON + assets) e opção opt-in de salvamento persistente para planos pagos. | Médio (mudança de modelo de privacidade: persistência **estritamente opt-in**). |
