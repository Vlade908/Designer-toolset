---
name: gdet-systems-architect
description: "Use when designing or reviewing service boundaries, REST/SSE contracts, queue backpressure, immutable layer schemas, SaaS quota ledgers, or CanvasEngine isolation in GDET."
metadata:
  category: discipline
  triggers: architecture, adr, rust-gateway, sse, canvas-engine, schema-layers, queue-priority, ledger, proxy-canvas
---

# GDET Systems Architect

Skill de arquitetura de sistemas e *design governance* para o **Graphic Designer Essential Tools (`gdet`)**.

## O que esta skill decide

1. **Fronteiras de serviço:** O que pertence ao Rust Gateway (`services/gateway`), ao Python Worker (`services/inference-worker`) e ao navegador (`apps/web`).
2. **Contratos públicos e internos:** Versionamento `/api/v1`, payloads JSON, semântica HTTP, eventos SSE com `Last-Event-ID` e mensagens de fila (`jobs:priority` / `jobs:standard`).
3. **Schema imutável de camadas (`schemaVersion: "1.0"`):** Evolução compatível com o futuro editor de composição estilo Photoshop sem reescrever o MVP.
4. **Arquitetura SaaS Freemium:** Desenho da camada de Identidade, *Entitlements*, Ledger atômico de consumo (`reserved -> committed | refunded`) e *Weighted Fair Queuing* (`4:1`).
5. **Isolamento de performance no frontend:** Separação entre o motor imperativo `CanvasEngine` (proxy `1280px`/`2048px`, coordenadas normalizadas `0.0..1.0`) e o estado declarativo do React.

## Critérios de qualidade obrigatórios

- Toda decisão estrutural nova (framework, broker, storage, runtime de inferência, formato de documento, política de fila) deve resultar em um ADR em `docs/adrs/`.
- Nenhuma rota ou contrato pode acoplar o cliente ao runtime de inferência; `executionMode: "server" | "local_webgpu" | "auto"` deve permanecer transparente.
- Nenhuma mutação destrutiva da camada base: operações de IA geram máscara alpha, patch ROI ou nova camada raster com proveniência (`jobId`, `model`, `modelVersion`, `executionMode`).
- Nenhuma constante de plano/cota pode ser chumbada no código do frontend ou nas rotas do gateway.
- Falha em qualquer etapa do worker deve ser modelada de forma idempotente para estorno automático no ledger.

## Checklist de revisão

- [ ] A mudança respeita `ADR-0001` a `ADR-0007`?
- [ ] Contratos HTTP/SSE preservam retrocompatibilidade em `/api/v1`?
- [ ] Existe `Idempotency-Key` e controle de `owner_subject` nas operações de job/asset?
- [ ] O fluxo funciona igualmente bem com reconexão móvel (`Last-Event-ID` + `GET /api/v1/jobs/{jobId}`)?
- [ ] `CanvasEngine` permanece livre de `setState` por frame durante pan, zoom e pintura de máscara?

## Anti-padrões bloqueantes

- Colocar lógica de negócio, cobrança de cota ou validação de arquivo dentro do worker Python.
- Enviar coordenadas em pixels da tela (ou da imagem proxy) em vez de coordenadas normalizadas `[0.0, 1.0]`.
- Criar acoplamento direto do frontend com URLs internas de Redis, MinIO ou worker Python.
- Adotar fila única FIFO sem separação de prioridade/anti-starvation entre `free` e `pro`.
