# Metodologia, Workflow e Separação de Ambientes — `gdet`

> Fluxo de desenvolvimento, estratégia de branches, Conventional Commits, gates de CI/CD, separação de ambientes (`local`, `staging`, `production`) e observabilidade.

---

## 1. Estratégia de Branches e Commits

- **Branch principal:** `main` (sempre protegida, sempre implantável, sem push direto).
- **Uma feature por branch:** Branches curtas criadas a partir de `main`:
  - `feat/<escopo>-<descricao-curta>` (ex.: `feat/gateway-atomic-ledger`)
  - `fix/<escopo>-<descricao-curta>` (ex.: `fix/canvas-mobile-pinch-zoom`)
  - `docs/<descricao-curta>` (ex.: `docs/adr-0006-quotas`)
  - `chore/<descricao-curta>` / `refactor/<descricao-curta>` / `sec/<descricao-curta>`
- **Conventional Commits obrigatório:**
  - Formato: `<tipo>(<escopo>): <descrição objetiva no imperativo>`
  - Escopos recomendados: `gateway`, `worker`, `web`, `canvas`, `schema`, `infra`, `docs`, `sec`.
  - Exemplo: `feat(gateway): enforce idempotency key and atomic quota reserve`

---

## 2. Checklist Obrigatório de Pull Request

- [ ] A mudança está vinculada a uma tarefa do [`docs/ROADMAP.md`](ROADMAP.md) ou issue.
- [ ] Respeita todos os ADRs em [`docs/adrs/`](adrs/) (ou inclui novo ADR aprovado).
- [ ] Se mudou contrato `/api/v1`, modelo de IA, limite de tier ou schema, atualizou `docs/ARCHITECTURE.md` e `.ai-context/ARCHITECTURE_SNAPSHOT.md`.
- [ ] **Segurança & LGPD:** Sem segredos, sem log de imagem/URL assinada, `owner_subject` validado, sanitização preservada, `ownershipAttestation` intacto no `inpaint`.
- [ ] **Licenças:** Nenhuma dependência/modelo novo com licença proibida (`BRIA RMBG` ou GPL/AGPL/NC).
- [ ] **Mobile & i18n:** Zero strings hardcoded; mudanças de UI testadas em viewport desktop e mobile.
- [ ] **Testes:** Cobertura adequada passando em CPU sem exigir GPU no CI.

---

## 3. Gates de CI/CD

### Pipeline de PR (obrigatório para merge em `main`)
1. **Governança & Segredos:** Gitleaks, verificação de links Markdown (quando `docs/` mudar) e ausência de arquivos em `.ai-context/local/`.
2. **Rust Gateway:** `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (incluindo integração e corrida do ledger), `cargo audit`, `cargo deny check`.
3. **Python Worker (CPU/Stub):** `ruff check`, `ruff format --check`, `mypy --strict`, `pytest` (unit + contrato em modo `stub`), `pip-audit`.
4. **Frontend Web:** Typecheck (`tsc --noEmit`), lint, checagem de i18n, Vitest + MSW, build de produção, Playwright E2E (desktop + mobile) contra gateway/worker stub, `npm audit`.

### Pipeline de Release / Promoção
- **Merge em `main` → `staging`:** Build de containers, Trivy scan, deploy automático, smoke test ponta a ponta + DAST baseline.
- **Tag SemVer (`vX.Y.Z`) → `production`:** Exige aprovação manual, execução da suite `gpu-regression` (quando houver mudança de modelo/worker) e rollout gradual com rollback automático em falha de healthcheck.

---

## 4. Separação Rigorosa de Ambientes

| Aspecto | `local` | `staging` | `production` |
| :--- | :--- | :--- | :--- |
| **Propósito** | Desenvolvimento diário e testes | Homologação, DAST, testes GPU e billing sandbox | Tráfego real de usuários |
| **Infraestrutura** | Docker Compose local | Infra isolada de cloud (scale-to-zero GPU) | Infra dedicada de produção (GPU auto-scale) |
| **Worker** | `WORKER_ENGINE=stub` padrão (GPU opcional via profile) | GPU real (modelos SHA-256 verificados) | GPU real (pool `priority` + `standard` WFQ) |
| **Storage Efêmero** | MinIO local (TTL 15 min) | Bucket S3/R2 privado dedicado (TTL 15 min) | Bucket S3/R2 privado dedicado (TTL 30 min) |
| **Banco / Redis** | Containers locais efêmeros | Instâncias isoladas sem dados reais | Instâncias gerenciadas, TLS e acesso privado |
| **CORS / Domínio** | `http://localhost:5173` | Domínio restrito de staging (noindex) | Domínio oficial HTTPS (HSTS preload) |
| **Segredos** | `.env` local (derivado de `.env.example`, fora do Git) | Secret Manager (`staging/*`) | Secret Manager (`prod/*`), rotação periódica |
| **Planos / Cotas** | Config local permissiva para dev | Config espelho de prod + sandbox de pagamento | Config oficial auditada |

### Topologia Docker Compose para Desenvolvimento Local (Prevista para Fase 0)
- `gateway` (Rust Axum em `:8080`)
- `worker` (Python em modo `stub` por padrão; profile `gpu` para inferência real com NVIDIA Container Toolkit)
- `web` (Vite dev server em `:5173` com proxy para `/api`)
- `redis` (Redis Streams + cache SSE)
- `postgres` (Identidade, tiers config e ledger atômico)
- `minio` (Storage S3-compatível + job inicializador de bucket privado e lifecycle TTL)

### Convenção de Variáveis de Ambiente (`.env.example`)
Nunca commitar valores reais. Principais chaves previstas:
- **Gateway:** `APP_ENV`, `HTTP_BIND`, `CORS_ALLOWED_ORIGINS`, `DATABASE_URL`, `REDIS_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `ASSET_TTL_SECONDS`, `SIGNED_URL_TTL_SECONDS`, `IP_HASH_SALT_ROTATION_HOURS`, `TIERS_CONFIG_PATH`.
- **Worker:** `WORKER_ENGINE` (`stub` | `pytorch` | `onnx`), `REDIS_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `MODELS_DIR`, `MODELS_MANIFEST_SHA256`, `WFQ_PRIORITY_WEIGHT`, `WFQ_STANDARD_WEIGHT`, `UPSCALE_TILE_SIZE`, `UPSCALE_TILE_OVERLAP`, `INPAINT_ROI_PADDING_PX`.
- **Frontend:** `VITE_API_BASE_URL`, `VITE_ENABLE_LOCAL_WEBGPU_FLAG`, `VITE_LOCAL_MODEL_URL`, `VITE_LOCAL_MODEL_SHA256`, `VITE_ORT_WASM_BASE_URL`.

### Hospedagem Estática e Binário WASM (WebGPU)
- O binário `ort-wasm-simd-threaded.asyncify.wasm` gerado pelo `onnxruntime-web` tem `27.42 MiB` (`28,747,738` bytes), excedendo o limite de `25 MiB` por arquivo de provedores como Cloudflare Pages.
- Quando `VITE_ORT_WASM_BASE_URL` aponta para um CDN/R2 (ex.: `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/`), o build omite `assets/ort-wasm-*.wasm` de `dist/assets/` e configura `ort.env.wasm.wasmPaths` no Web Worker.
- Quando `VITE_ORT_WASM_BASE_URL` está vazia, o build mantém o fallback local empacotado em `dist/assets/`.
- Para publicar os binários pinados em bucket R2/S3 próprio e executar o smoke test de staging, siga [`docs/STAGING_DEPLOY.md`](STAGING_DEPLOY.md) e [`infra/scripts/publish_ort_wasm.py`](../infra/scripts/publish_ort_wasm.py).

---

## 5. Observabilidade e Operação

- **Logs Estruturados (JSON):** `timestamp`, `level`, `service`, `env`, `request_id`, `job_id`, `event`, `duration_ms`, `error_code` (zero PII, zero imagem, zero URL assinada).
- **Tracing Distribuído:** Contexto `traceparent` (OpenTelemetry / W3C) propagado de `apps/web` → Rust Gateway → mensagem da fila → Python Worker.
- **Métricas Principais (Prometheus/OTel):**
  - *RED Gateway:* taxa de requisições, erros por código (`402`/`413`/`422`/`429`/`5xx`), latência de upload/sanitize.
  - *Filas & WFQ:* profundidade e idade média do job mais antigo em `jobs:priority` vs. `jobs:standard`.
  - *Worker & GPU:* tempo de inferência p50/p95 por modelo, uso/pico de VRAM, contagem de `CUDA OOM`.
  - *Ledger SaaS:* reservas, commits, **estornos automáticos** (pico de estorno = alerta crítico de saúde do worker).
  - *Efêmero:* taxa de limpeza do *sweeper* e verificação de ausência de objetos vencidos no bucket.
- **Alertas Essenciais:**
  - Taxa de falha/estorno > 5% em 5 min.
  - Idade máxima de fila `jobs:priority` > 30s ou `jobs:standard` > 5 min.
  - Objetos no bucket acima de `TTL + 15 min` (falha de lifecycle/sweeper).
  - Orçamento diário de GPU do tier `free` atingindo 80% / 100% (*circuit breaker*).
