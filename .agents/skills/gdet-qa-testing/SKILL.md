---
name: gdet-qa-testing
description: "Use when designing test strategies, unit/integration/contract tests, GPU-free CI mocks, ledger race-condition tests, visual regression checks, or mobile Playwright E2E tests in GDET."
metadata:
  category: discipline
  triggers: testing, qa, tdd, vitest, playwright, msw, ssim, psnr, fuzzing, mock-worker, race-condition, mobile-e2e
---

# GDET QA & Testing Strategy

Skill de garantia de qualidade, contratos de ML e testes automatizados para **Graphic Designer Essential Tools (`gdet`)**.

## O que esta skill decide

1. **Pirâmide de testes por camada:** Escopo mínimo obrigatório para Rust Gateway, Python Worker e Frontend/CanvasEngine.
2. **Estratégia de CI sem GPU:** Padrão de *stub/mock* determinístico do worker para manter o CI padrão rápido e com custo zero de GPU.
3. **Validação de modelos (suite GPU dedicada):** Regressão visual e numérica com métricas objetivas (SSIM, PSNR, erro médio de máscara alpha, ausência de *seams* no tiling).
4. **Testes críticos de SaaS e segurança:** Concorrência/corrida no ledger atômico, estorno automático em falha, *decompression bombs*, polyglots e testes anti-IDOR.
5. **Qualidade mobile e resiliência:** E2E com Playwright simulando touch, viewport mobile, perda de rede/reconexão SSE com `Last-Event-ID` e metas de FPS no `CanvasEngine`.

## Critérios de qualidade obrigatórios

- **Rust Gateway:** Cobertura >= 80% em módulos críticos (validador de imagem, ledger, scheduler, auth/IDOR); testes de corrida concorrente provando que 10 requisições simultâneas com cota=1 reservam exatamente 1 job.
- **Python Worker:** Testes de contrato de entrada/saída, *tiling* (borda/padding/blend) e ROI *crop-and-composite* rodando em CPU no CI via stub determinístico; suite GPU executada em release/alteração de modelo.
- **Frontend:** Testes unitários (Vitest) para transformação de coordenadas normalizadas (`0..1`), heurística de fallback WebGPU→server e i18n sem chaves órfãs; E2E (Playwright + MSW) cobrindo desktop e viewport mobile.
- **Segurança:** Corpus mínimo de imagens malformadas/truncadas/EXIF-sujo/teto-excedido no `cargo test` e alvo contínuo de `cargo-fuzz` no parser de cabeçalho/decode.

## Checklist de revisão

- [ ] Os novos testes rodam no CI padrão **sem depender de GPU ou internet externa**?
- [ ] Há teste garantindo estorno (`refunded`) quando o worker falha ou sofre timeout?
- [ ] Alterações no canvas incluem teste de conversão `tela <-> proxy <-> normalizado (0..1)`?
- [ ] Há cobertura de mensagens de erro/limite (`402`, `429`, `413`, `422`) no frontend?
- [ ] Nenhum dado ou imagem real de usuário foi adicionado como fixture de teste?

## Anti-padrões bloqueantes

- Depender de download de pesos ou GPU em nuvem para validar PRs comuns.
- Testar apenas o *happy path* ignorando reconexão SSE, timeout de worker ou upload malformado.
- Snapshot tests frágeis de pixels exatos entre GPUs distintas em vez de métricas perceptuais (SSIM/PSNR) com tolerância documentada.
- Deixar rotas de `DELETE /api/v1/assets/{assetId}` ou `owner_subject` sem teste negativo (403/404).
