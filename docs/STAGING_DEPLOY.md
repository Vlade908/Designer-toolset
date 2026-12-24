# Runbook de Deploy e Smoke Test — Staging (`gdet`)

Este guia consolida a publicação dos binários WebGPU/WASM pinados (`onnxruntime-web@1.31.1`), a subida do stack endurecido ([`infra/docker-compose.staging.yml`](../infra/docker-compose.staging.yml)) e o checklist de validação ponta a ponta antes de promover para produção.

> **Restrição atual de escala:** mantenha **1 réplica** de `gateway-rust` enquanto os mapas efêmeros de `assets` e `jobs` residirem em memória (`RwLock<HashMap>`). Ledger, sessões e assinaturas já são duráveis no PostgreSQL 16.

---

## 1. Publicação do `.wasm` Pinado (`onnxruntime-web@1.31.1`)

O binário `ort-wasm-simd-threaded.asyncify.wasm` tem **`27.42 MiB` (`28,747,738` bytes)**, ultrapassando o limite de `25 MiB` por arquivo de provedores estáticos como **Cloudflare Pages**.

### Opção A — Bucket R2 / S3 próprio (recomendado para produção e staging estável)

1. Valide arquivos, hashes SHA-256 e headers sem enviar pela rede:
   ```powershell
   python infra/scripts/publish_ort_wasm.py `
     --dry-run `
     --bucket gdet-assets `
     --public-base-url https://assets.staging.example.com `
     --apply-cors `
     --cors-origin https://app.staging.example.com
   ```
2. Defina as credenciais no ambiente (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` e `R2_ENDPOINT_URL` / `S3_ENDPOINT_URL` — nunca commite chaves) e execute o upload real (requer `boto3`):
   ```powershell
   python infra/scripts/publish_ort_wasm.py `
     --bucket gdet-assets `
     --endpoint-url $env:R2_ENDPOINT_URL `
     --region auto `
     --public-base-url https://assets.staging.example.com `
     --apply-cors `
     --cors-origin https://app.staging.example.com
   ```
   O script envia `ort-wasm-simd-threaded.asyncify.wasm` (`Content-Type: application/wasm`) e `ort-wasm-simd-threaded.asyncify.mjs` (`Content-Type: text/javascript; charset=utf-8`) para `ort/1.31.1/` com `Cache-Control: public, max-age=31536000, immutable` e metadado `sha256`.
3. Configure no domínio customizado do R2/CDN (ex.: **Cloudflare Transform Rule — Modify Response Header**) o header:
   ```text
   Cross-Origin-Resource-Policy: cross-origin
   ```
   Isso prepara o bucket tanto para uso atual quanto para eventual ativação futura de `COOP`/`COEP` (`SharedArrayBuffer` / multi-thread WASM).

### Opção B — CDN público rápido (staging inicial)

```dotenv
VITE_ORT_WASM_BASE_URL=https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/
```

### Build do Frontend (`apps/web`)

- **Com `VITE_ORT_WASM_BASE_URL` definida (hospedagem estática com teto de 25 MiB):**
  ```powershell
  cd apps/web
  $env:VITE_API_BASE_URL = "https://api.staging.example.com"
  $env:VITE_ORT_WASM_BASE_URL = "https://assets.staging.example.com/ort/1.31.1/"
  npm ci
  npm run build
  ```
  O plugin Vite `excludeExternalOrtWasm` omite `assets/ort-wasm-*.wasm` de `dist/assets/` (maior arquivo final: `index-*.js`, ~`313 kB`). O arquivo `apps/web/public/_headers` é copiado automaticamente para `dist/_headers`.
- **Fallback local (VPS/Nginx/Docker sem teto de 25 MiB):** deixe `VITE_ORT_WASM_BASE_URL` vazia. O Vite empacota `ort-wasm-simd-threaded.asyncify.wasm` localmente em `dist/assets/`.

---

## 2. Subida do Staging (`infra/docker-compose.staging.yml`)

### Pré-requisitos e variáveis obrigatórias (fail-fast no boot)

O `gateway-rust` recusa subir fora de `APP_ENV=local` se qualquer segredo estiver vazio ou igual ao padrão de dev (`dev_local_*`, `minioadmin`). Defina no arquivo `.env.staging` (fora do Git):

```dotenv
APP_ENV=staging
GDET_API_DOMAIN=api.staging.example.com
CORS_ALLOWED_ORIGINS=https://app.staging.example.com

POSTGRES_DB=gdet
POSTGRES_USER=gdet
POSTGRES_PASSWORD=<senha_forte_gerada>

SESSION_SIGNING_SECRET=<32+_bytes_aleatorios>
BILLING_PROVIDER=stripe
STRIPE_API_KEY=sk_test_<chave_sandbox>
BILLING_WEBHOOK_SECRET=whsec_<segredo_endpoint_stripe>
BILLING_SUCCESS_URL=https://app.staging.example.com/?billing=success
BILLING_CANCEL_URL=https://app.staging.example.com/?billing=cancelled

S3_BUCKET=gdet-ephemeral
S3_REGION=us-east-1
S3_ACCESS_KEY=<access_key_nao_default>
S3_SECRET_KEY=<secret_key_nao_default>

FREE_TIER_PAUSED=false
WORKER_ENGINE=stub # troque para 'gpu' ao subir com docker-compose.gpu.yml
```

> **Topologia de cookies:** mantenha frontend e API no mesmo *site* (`app.<dominio>` + `api.<dominio>`) para que o cookie `gdet_session` (`HttpOnly; Secure; SameSite=Lax`) trafegue sem bloqueio do navegador.

Copie e ajuste os IDs de preço do Stripe Test Mode:

```powershell
Copy-Item infra/config/tiers.staging.example.json infra/config/tiers.staging.json
# Substitua price_test_pro_monthly_replace_me e price_test_studio_monthly_replace_me
```

### Inicialização

- **Sem GPU (validação de infra, gateway, Postgres, billing e SSE com worker `stub`):**
  ```powershell
  docker compose --env-file .env.staging -f infra/docker-compose.staging.yml up -d --build
  ```
- **Com GPU NVIDIA (BiRefNet + Real-ESRGAN + LaMa LRU-1):**
  ```powershell
  python infra/scripts/fetch_models.py all
  docker compose --env-file .env.staging `
    -f infra/docker-compose.staging.yml `
    -f infra/docker-compose.gpu.yml up -d --build
  ```

### Verificação de boot e isolamento

- [ ] `docker compose --env-file .env.staging -f infra/docker-compose.staging.yml ps` mostra `postgres`, `redis`, `s3`, `gateway-rust` e `worker-python` como `healthy` (`s3-init` exited `0`).
- [ ] Apenas `edge-proxy` publica portas (`80` e `443`); `postgres`, `redis`, `s3`, `gateway-rust` e `worker-python` não expõem portas no host.
- [ ] `curl -fsS https://api.staging.example.com/healthz` e `/readyz` retornam `200 OK`.
- [ ] Restringir `connect-src` e `img-src` em `apps/web/public/_headers` para as origens exatas de produção quando os domínios finais estiverem definidos.

---

## 3. Checklist de Smoke Test Ponta a Ponta

### A. Edge, Headers e Sessão
- [ ] Abrir `https://app.staging.example.com/` sem erros de console nem violações de CSP.
- [ ] Confirmar headers de resposta do frontend (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cache-Control: public, max-age=31536000, immutable` em `/assets/*` e `no-cache` em `/index.html`).
- [ ] Confirmar `GET /api/v1/entitlements/me` retorna `200 OK` e grava o cookie `gdet_session` com atributos `HttpOnly`, `Secure` e `SameSite=Lax`.
- [ ] Confirmar que `tier` inicial é `free` com fila `standard`.

### B. Upload e Sanitização
- [ ] Enviar PNG/JPEG válido com metadados EXIF/GPS: sidebar exibe `Original` / `Proxy`, canvas renderiza centralizado com `Zoom` ajustado (`!= 100%` quando diferente da janela).
- [ ] Confirmar que o asset sanitizado não preserva EXIF/GPS.
- [ ] Enviar arquivo não-imagem (ex.: `.txt` renomeado para `.png`): gateway bloqueia nos *magic bytes* com `415 Unsupported Media Type`.

### C. Pipelines de IA (`Nuvem · GPU`)
- [ ] **`remove_bg` (BiRefNet):** stream SSE avança até `completed`, ledger confirma `committed`, comparação **Antes / Depois / Comparar** e fundo xadrez funcionam, download gera PNG transparente válido.
- [ ] **`upscale` (Real-ESRGAN):** fator `2x` conclui com progresso SSE e download do PNG upscalado; imagem que ultrapasse o teto de MP do tier `free` é bloqueada antes de enfileirar.
- [ ] **`inpaint` (LaMa):** sem `ownershipAttestation` ou máscara, execução é bloqueada; com máscara pintada + declaração marcada, conclui via ROI e download gera PNG limpo mantendo pixels externos intactos.
- [ ] **Cancelamento e estorno:** cancelar um job em andamento transiciona o ledger para `refunded` e devolve a cota.
- [ ] **Descarte efêmero:** clicar em **Descartar agora** remove o asset (`DELETE /api/v1/assets/{id}` → subsequente `GET` retorna `404`).

### D. Stripe Test Mode e Webhooks
- [ ] Iniciar listener em terminal do operador:
  ```powershell
  stripe listen --forward-to https://api.staging.example.com/api/v1/billing/webhooks/stripe
  ```
- [ ] Abrir **Planos & Uso**, vincular e-mail (opcional) e iniciar checkout do plano **`pro`**.
- [ ] Confirmar redirecionamento para `https://checkout.stripe.com/...` e concluir com cartão de teste Stripe (`4242...`).
- [ ] Confirmar no log do `stripe listen` entrega `200 OK` (`"status": "processed"`) para `checkout.session.completed`.
- [ ] No retorno `?billing=success`, confirmar header atualizado para **`Plano: pro`** e **`Fila: priority`** (e persistência após reload).
- [ ] Reenviar o mesmo evento (`stripe events resend <evt_id>`) e confirmar resposta idempotente `"duplicate_ignored"`.
- [ ] Abrir **Gerenciar assinatura** (`POST /api/v1/billing/portal`) e confirmar redirecionamento válido ao Billing Portal.
- [ ] Disparar `stripe trigger invoice.payment_failed` (formato `parent.subscription_details.subscription` incluído) e confirmar HTTP `200` com status `past_due`.

### E. Inferência `Local · WebGPU`
- [ ] Confirmar que **`Nuvem · GPU`** é o modo inicial padrão ao carregar a página.
- [ ] Selecionar **`Local · WebGPU`**, confirmar nota discreta de compilação inicial de shaders (~1–2 min).
- [ ] Baixar o modelo `BiRefNet-lite` (MIT) em OPFS com barra de progresso e validação SHA-256.
- [ ] Verificar no DevTools Network que `ort-wasm-simd-threaded.asyncify.wasm` e `.mjs` são servidos a partir de `VITE_ORT_WASM_BASE_URL` (HTTP `200`, `Content-Type: application/wasm`, cache `immutable`).
- [ ] Executar `remove_bg` com uma imagem local: confirmar **0 uploads** para `/api/v1/assets/upload`, preview transparente e exportação PNG.
- [ ] Testar **Limpar cache** e confirmar remoção do modelo em OPFS.
