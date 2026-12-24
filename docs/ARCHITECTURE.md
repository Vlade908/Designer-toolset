# Arquitetura Técnica — Graphic Designer Essential Tools (`gdet`)

> Documento de referência da arquitetura do sistema. Para decisões individuais e justificativas detalhadas, consulte [`docs/adrs/`](adrs/).

## 1. Visão Geral da Arquitetura

O sistema adota uma arquitetura **em camadas com fronteiras rígidas de confiança**, otimizada para segurança de memória, baixo custo de inferência e evolução contínua para um editor em camadas.

```mermaid
flowchart LR
    subgraph Client["Browser (apps/web)"]
        UI["React + Tailwind + i18n"]
        CE["CanvasEngine (TS puro / OffscreenCanvas / Proxy)"]
        LG["WebGPU Runtime (Fase 4 opcional + OPFS)"]
    end

    subgraph Edge["Rust Gateway (apps/gateway-rust)"]
        GW["Axum + Tokio + Tower"]
        AUTH["Auth / Sessão + Entitlements"]
        LEDGER["Ledger Atômico de Cotas"]
        SAN["Validador + Re-encode Sanitizador (EXIF strip)"]
        SSE["Broker SSE (Last-Event-ID)"]
    end

    subgraph Data["Infraestrutura Desacoplada"]
        REDIS["Redis Streams (jobs:priority / jobs:standard) + Cache SSE"]
        DB["PostgreSQL (Identidade, Tiers Config, Ledger Auditável)"]
        OBJ["Storage Efêmero S3-compatível (MinIO / R2 / S3, TTL 30m)"]
    end

    subgraph Worker["Isolado: Zero Egress, Non-Root, RO Rootfs"]
        PY["Python Inference Worker (BiRefNet, Real-ESRGAN/SwinIR, LaMa)"]
        ORT["Rust ort (Fase 4+: pós-proc / ONNX leves)"]
    end

    UI <-->|"Estado declarativo"| CE
    UI -->|"HTTPS streaming + Idempotency-Key"| GW
    GW --> AUTH
    GW --> LEDGER
    LEDGER --> DB
    GW --> SAN
    SAN -->|"Apenas imagem limpa"| OBJ
    GW -->|"Enqueue WFQ"| REDIS
    SSE -.->|"SSE progresso/resultado"| UI
    REDIS -->|"Eventos"| SSE
    PY -->|"Consome WFQ 4:1"| REDIS
    PY -->|"Lê sanitizado / Escreve resultado"| OBJ
    PY -->|"Publica status"| REDIS
    ORT -.->|"Blend/tiling/ONNX leve"| OBJ
    CE -.->|"Fase 4 (desktop capaz)"| LG
```

---

## 2. Estratégia Híbrida e Matriz de Runtime (Dia 1 → Fase 4)

A arquitetura define o contrato `executionMode: "server" | "local_webgpu" | "auto"` desde o Dia 1:

- **Fases 1–3 (MVP):** Execução padrão e garantida no **Python Worker server-side** para previsibilidade de qualidade, compatibilidade universal (incluindo iOS/Android e PCs antigos) e menor complexidade operacional inicial.
- **Fase 4 (Otimização Progressiva):** Ativação do **WebGPU Local-First** (`onnxruntime-web` + cache persistente em OPFS) para desktops com hardware suficiente, mantendo fallback automático e silencioso para `"server"`.

### Quando Usar Browser WebGPU vs. Rust (`ort`) vs. Python Worker

| Camada | Ferramentas Ideais | Quando Usar | Quando NÃO Usar |
| :--- | :--- | :--- | :--- |
| **Browser WebGPU** (`onnxruntime-web`) | `BiRefNet-lite` (INT8/FP16), `LaMa` em ROI pequeno experimental | Desktops com `navigator.gpu` + `deviceMemory >= 4`, para zerar custo de GPU em servidor em tarefas leves/médias. | Mobile/iOS (limite ~300–500 MB), `Real-ESRGAN 4x` em 4K, ou kernels > ~2s (risco GPU TDR no Windows). |
| **Rust (`ort`)** | Pós-processamento determinístico, blending/feathering de tiles, compose de alpha e modelos ONNX pequenos/estáveis | Operações de baixa latência em CPU/GPU com grafo ONNX congelado e sem dependência do ecossistema PyTorch. | Modelos com operadores customizados PyTorch, controle avançado de CUDA/TensorRT ou trocas rápidas de arquitetura de pesquisa. |
| **Python Worker Isolado** | `BiRefNet` full-res, `Real-ESRGAN`, `SwinIR`, `LaMa` FP16/ONNX-GPU | Inferência pesada em GPU, *tiling* de alta resolução, *batching* controlado e gerenciamento fino de VRAM. | Receber uploads diretos da internet, validar auth/cotas ou servir HTTP público. |

---

## 3. Fluxo Completo de Processamento (Sequência com Ledger e Reconexão)

```mermaid
sequenceDiagram
    actor U as Usuário (Mobile/Desktop)
    participant FE as Web App + CanvasEngine
    participant GW as Rust Gateway
    participant DB as PostgreSQL (Ledger)
    participant S3 as Storage Efêmero (TTL 30m)
    participant Q as Redis Streams
    participant W as Python Worker

    U->>FE: Seleciona imagem
    FE->>FE: Gera proxy local leve (opcional) / inicia upload stream
    FE->>GW: POST /api/v1/assets/upload
    GW->>GW: Magic bytes + teto MP/MB + decode seguro + re-encode (strip EXIF/GPS)
    GW->>S3: Grava original limpo + proxy (TTL 30m)
    GW-->>FE: 201 { assetId, proxyUrl, width, height, expiresAt }

    U->>FE: Pinta máscara (coordenadas normalizadas 0..1) e confirma operação
    FE->>GW: POST /api/v1/jobs (Idempotency-Key)
    GW->>DB: BEGIN: verifica cota -> cria ledger_entry(state=reserved)
    GW->>Q: XADD jobs:priority ou jobs:standard
    GW-->>FE: 202 { jobId, queueLane, ledgerEntryId, eventsUrl }

    FE->>GW: GET /api/v1/jobs/{jobId}/events (SSE)
    Q->>W: Consume WFQ (4:1 priority:standard)
    W->>S3: Lê artefato sanitizado (+ máscara)
    W->>W: Inferência (BiRefNet / Real-ESRGAN tiled / LaMa ROI)
    W->>S3: Grava resultado (máscara alpha / raster / patch ROI)
    W->>Q: Publica job.progress / job.completed (ou job.failed)
    Q->>GW: Stream evento
    GW->>DB: Se completed: reserved->committed | Se failed: reserved->refunded
    GW-->>FE: SSE event (id, data) — reconectável via Last-Event-ID
    FE->>GW: GET /api/v1/assets/{resultAssetId}
    FE->>FE: Adiciona nova camada imutável no Document
```

---

## 4. Contratos de Comunicação HTTP + SSE (`/api/v1`)

Todas as respostas usam `Content-Type: application/json` (exceto uploads multipart/stream e SSE). Erros seguem estrutura padronizada:

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "messageKey": "errors.quota.exceeded",
    "requestId": "01J8Z9X...",
    "details": { "tier": "free", "resetAt": "2026-12-24T00:00:00Z" }
  }
}
```

### 4.1 `GET /api/v1/entitlements/me`
Retorna as permissões e limites reais parametrizados pelo backend (zero hardcode no frontend).

```json
{
  "subjectType": "anonymous_session",
  "tier": "free",
  "quota": {
    "period": "daily",
    "limit": 15,
    "used": 3,
    "reserved": 1,
    "remaining": 11,
    "resetAt": "2026-12-24T00:00:00Z"
  },
  "limits": {
    "maxUploadBytes": 15728640,
    "maxInputMegapixels": 12,
    "maxUpscaleOutputMegapixels": 16,
    "allowedUpscaleFactors": [2, 4],
    "allowedExecutionModes": ["server"]
  },
  "queueLane": "standard",
  "features": {
    "localWebGpuEnabled": false,
    "batchJobsEnabled": false,
    "ownershipAttestationRequiredForInpaint": true
  }
}
```

### 4.2 `POST /api/v1/assets/upload`
- **Entrada:** `multipart/form-data` com campo `file` (streaming com corte de bytes antes de alocar buffer) e parâmetro opcional `purpose: "source" | "mask"`.
- **Saída (`201 Created`):**

```json
{
  "assetId": "01J9A0B1C2D3E4F5G6H7J8K9M0",
  "mimeType": "image/webp",
  "width": 3840,
  "height": 2160,
  "sha256": "e3b0c44298fc1c149afbf4c8996fb924...",
  "proxyUrl": "/api/v1/assets/01J9A0B1C2D3E4F5G6H7J8K9M1",
  "proxyWidth": 1280,
  "proxyHeight": 720,
  "metadataStripped": true,
  "expiresAt": "2026-12-23T22:00:00Z"
}
```

### 4.3 `POST /api/v1/jobs`
- **Headers obrigatórios:** `Idempotency-Key: <uuid>`.
- **Entrada:**

```json
{
  "operation": "inpaint",
  "executionMode": "auto",
  "sourceAssetId": "01J9A0B1C2D3E4F5G6H7J8K9M0",
  "maskAssetId": "01J9A0B1C2D3E4F5G6H7J8K9M2",
  "normalizedRoi": {
    "x": 0.42,
    "y": 0.55,
    "width": 0.18,
    "height": 0.12
  },
  "params": {
    "paddingPx": 128,
    "blendFeatherPx": 8
  },
  "ownershipAttestation": true
}
```

- **Saída (`202 Accepted`):**

```json
{
  "jobId": "01J9A1X2Y3Z4...",
  "status": "queued",
  "queueLane": "standard",
  "effectiveExecutionMode": "server",
  "ledgerEntryId": "01J9A1L2E3D4...",
  "eventsUrl": "/api/v1/jobs/01J9A1X2Y3Z4.../events",
  "expiresAt": "2026-12-23T22:00:00Z"
}
```

*(Para `upscale`: `params: { scaleFactor: 2 | 4, model: "real_esrgan_x4plus" | "swinir" }`. Para `remove_bg`: `params: { outputMode: "alpha_mask" | "rgba_cutout", model: "birefnet" }`. Para `inpaint`, `ownershipAttestation: true` é obrigatório — caso ausente ou `false`, retorna `422 Unprocessable Entity`.)*

### 4.4 `GET /api/v1/jobs/{jobId}` e `DELETE /api/v1/jobs/{jobId}`
- `GET`: Usado para hidratação após recarga, troca de aba ou bloqueio de tela em dispositivos móveis. Retorna estado atual, progresso (`0..100`), `ledgerState` (`reserved` | `committed` | `refunded`), erro (se houver) e `result` (quando concluído).
- `DELETE`: Solicita cancelamento do job (sinaliza `job:cancel:{jobId}` no Redis), interrompe o worker quando ativo e dispara estorno automático idempotente (`reserved -> refunded`) emitindo `job.cancelled`.

### 4.5 `GET /api/v1/jobs/{jobId}/events` (SSE)
- Suporta reconexão via header `Last-Event-ID`.
- O Redis mantém buffer circular curto (ex.: últimos 50 eventos ou 30 min) por `jobId` para replay sem perda.
- Eventos emitidos: `job.queued`, `job.started`, `job.progress`, `job.completed`, `job.failed`.

```text
id: 1734990001000-0
event: job.progress
data: {"jobId":"01J9A1X2Y3Z4...","stage":"tiling_inference","percent":62,"completedTiles":10,"totalTiles":16}

id: 1734990004500-0
event: job.completed
data: {"jobId":"01J9A1X2Y3Z4...","ledgerState":"committed","result":{"layerType":"patch","assetId":"01J9A2...","offset":{"x":1484,"y":1060},"boundingBox":{"width":947,"height":515},"provenance":{"model":"big-lama","modelVersion":"1.0","executionMode":"server"}}}
```

### 4.6 `GET /api/v1/assets/{assetId}` e `DELETE /api/v1/assets/{assetId}`
- `GET`: Valida `owner_subject`; entrega stream direto ou redireciona para URL assinada S3 com validade `<= 5 min` e headers `Cache-Control: private, no-store` e `X-Content-Type-Options: nosniff`.
- `DELETE`: Valida `owner_subject`; remove imediatamente original, proxy e derivados do bucket e invalida metadados no cache (`204 No Content`).

---

## 5. Schema Imutável de Documento em Camadas (`schemaVersion: "1.0"`)

Projetado para evoluir de utilitários MVP para um editor de composição multicamada estilo Photoshop sem reescrever o estado do canvas nem os contratos da IA:

```json
{
  "schemaVersion": "1.0",
  "id": "doc_01J9A0...",
  "canvas": {
    "width": 3840,
    "height": 2160,
    "colorSpace": "srgb",
    "dpi": 72
  },
  "activeLayerId": "lyr_patch_02",
  "historyCursor": 2,
  "assets": {
    "ast_src_01": {
      "id": "ast_src_01",
      "mimeType": "image/webp",
      "width": 3840,
      "height": 2160,
      "sha256": "abc123...",
      "storage": "ephemeral_remote",
      "expiresAt": "2026-12-23T22:00:00Z"
    },
    "ast_mask_01": {
      "id": "ast_mask_01",
      "mimeType": "image/png",
      "width": 3840,
      "height": 2160,
      "sha256": "def456...",
      "storage": "ephemeral_remote",
      "expiresAt": "2026-12-23T22:00:00Z"
    },
    "ast_patch_02": {
      "id": "ast_patch_02",
      "mimeType": "image/png",
      "width": 947,
      "height": 515,
      "sha256": "789ghi...",
      "storage": "ephemeral_remote",
      "expiresAt": "2026-12-23T22:00:00Z"
    }
  },
  "layers": [
    {
      "id": "lyr_base_01",
      "type": "raster",
      "name": "base_image",
      "visible": true,
      "locked": true,
      "opacity": 1.0,
      "blendMode": "normal",
      "transform": { "a": 1, "b": 0, "c": 0, "d": 1, "tx": 0, "ty": 0 },
      "offset": { "x": 0, "y": 0 },
      "boundingBox": { "width": 3840, "height": 2160 },
      "assetId": "ast_src_01",
      "maskLayerId": "lyr_mask_01"
    },
    {
      "id": "lyr_mask_01",
      "type": "mask",
      "name": "alpha_cutout",
      "visible": true,
      "locked": false,
      "opacity": 1.0,
      "blendMode": "normal",
      "transform": { "a": 1, "b": 0, "c": 0, "d": 1, "tx": 0, "ty": 0 },
      "offset": { "x": 0, "y": 0 },
      "boundingBox": { "width": 3840, "height": 2160 },
      "assetId": "ast_mask_01",
      "provenance": {
        "jobId": "job_01J9A0...",
        "model": "birefnet",
        "modelVersion": "1.0",
        "executionMode": "server"
      }
    },
    {
      "id": "lyr_patch_02",
      "type": "patch",
      "name": "inpaint_cleanup_1",
      "visible": true,
      "locked": false,
      "opacity": 1.0,
      "blendMode": "normal",
      "transform": { "a": 1, "b": 0, "c": 0, "d": 1, "tx": 1484, "ty": 1060 },
      "offset": { "x": 1484, "y": 1060 },
      "boundingBox": { "width": 947, "height": 515 },
      "assetId": "ast_patch_02",
      "provenance": {
        "jobId": "job_01J9A1...",
        "model": "big-lama",
        "modelVersion": "1.0",
        "executionMode": "server"
      }
    }
  ]
}
```

Tipos futuros já previstos em `Layer.type`: `"text"` e `"adjustment"` (com `blendMode` preparado para `normal`, `multiply`, `screen`, `overlay`, `soft_light` etc.).

---

## 6. Camada SaaS Freemium: Identidade, Cotas, Ledger e Filas

### 6.1 Tabela de Tiers (Configuração Externa — Valores de Referência)

| Parâmetro | `free` | `pro` | `studio` *(futuro)* |
| :--- | :--- | :--- | :--- |
| Identidade | Sessão anônima assinada + IP (ou conta) | Conta autenticada | Organização / time |
| Cota server-side | 15 jobs / dia | 600 jobs / mês | Custom / pacotes |
| Execução WebGPU (Fase 4) | Ilimitada (custo zero no servidor) | Ilimitada | Ilimitada |
| Upload máximo | 15 MB / 12 MP | 50 MB / 36 MP | Configurável |
| Upscale máximo | 2x (4x até 16 MP saída) | 2x e 4x até 64 MP saída | Configurável + lotes |
| Fila de processamento | `jobs:standard` | `jobs:priority` | `jobs:priority` |
| Concorrência por sujeito | 1 job ativo | 3 jobs ativos | Configurável |

### 6.2 Máquina de Estados do Ledger Atômico

```mermaid
stateDiagram-v2
    [*] --> reserved: POST /api/v1/jobs (Idempotency-Key + débito atômico)
    reserved --> committed: job.completed (worker gravou resultado)
    reserved --> refunded: job.failed / timeout / CUDA OOM / cancelamento
    committed --> [*]
    refunded --> [*]
```

- **Prevenção de corrida:** A reserva executa em transação atômica com *row-level lock* (ou `CHECK (used + reserved <= limit)` no PostgreSQL). Requisições paralelas não conseguem ultrapassar a cota.
- **Prevenção de cobrança dupla:** A chave `Idempotency-Key` garante que reenvios móveis retornem o mesmo `jobId` e `ledgerEntryId`.
- **Reconciliação:** Um *sweeper* periódico no Rust Gateway estorna automaticamente entradas em `reserved` cujo job excedeu o deadline máximo sem heartbeat do worker.

### 6.3 Prioridade de Fila com Anti-Starvation (WFQ)

Os workers leem `jobs:priority` e `jobs:standard` em ciclos ponderados **`4:1`** (configurável por variável de ambiente):
- Até 4 jobs consecutivos de `jobs:priority` antes de atender 1 job de `jobs:standard` (se houver pendência).
- Se uma das filas estiver vazia, o worker atende imediatamente a outra (zero GPU ociosa).
- Garante baixa latência para assinantes `pro` mesmo em picos virais do `free`, sem jamais causar *starvation* no plano gratuito.

---

## 7. Arquitetura Mobile-First e Proxy Canvas

1. **Heurística de Execução (`auto`):** O navegador escolhe `"server"` silenciosamente se ocorrer qualquer uma das condições: `!navigator.gpu`, `navigator.deviceMemory < 4`, `userAgent`/viewport mobile com tela estreita/baixa GPU, ou falha prévia de inicialização/OOM/TDR registrada em sessão.
2. **Proxy em Memória:** `CanvasEngine` redimensiona a visualização ativa para `<= 1280px` (lado maior) em dispositivos móveis/baixa RAM e `<= 2048px` em desktop. Uma imagem de 24 MP deixa de consumir ~96 MB de buffer descomprimido para consumir ~6 MB em memória.
3. **Mapeamento Normalizado:** Todos os traços de máscara e caixas ROI são convertidos para `[0.0, 1.0]` antes do envio ao servidor, onde o worker projeta com exatidão sobre a resolução original.
4. **Resiliência de Rede:** Persistência leve do `jobId` e metadados do documento em `IndexedDB`/`sessionStorage`. Ao voltar de bloqueio de tela ou troca de aba, o app consulta `GET /api/v1/jobs/{jobId}` e retoma `GET /api/v1/jobs/{jobId}/events` com `Last-Event-ID`.
