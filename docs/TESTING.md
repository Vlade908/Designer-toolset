# Estratégia e Regras de Testes — `gdet`

> Pirâmide de testes, metas de cobertura, política de **custo zero de GPU no CI padrão** e validação mobile para o **Graphic Designer Essential Tools (`gdet`)**.

---

## 1. Princípio Fundamental: CI Padrão 100% CPU

Pull Requests comuns **não** devem depender de GPUs em nuvem, downloads de pesos de centenas de MB nem serviços pagos.
- O worker Python possui um modo explícito `WORKER_ENGINE=stub` que respeita exatamente os mesmos contratos de fila, progresso SSE, dimensões de saída, máscara alpha e patch ROI de forma determinística e instantânea em CPU.
- A validação com modelos reais em GPU roda em uma **suite dedicada (`gpu-regression`)** acionada manualmente, em agendamento controlado ou ao alterar versões de modelo/quantização/tiling.

---

## 2. Pirâmide de Testes por Camada

### 2.1 Rust Gateway (`services/gateway`)
| Tipo | Escopo Principal | Ferramenta |
| :--- | :--- | :--- |
| **Unitários** | Validador de *magic bytes*, cálculo `checked_mul` de dimensões, mapeamento de erros, serialização `Document`/`Layer`, máquina de estados do ledger, parser de configuração de tiers. | `cargo test` |
| **Integração** | Fluxo completo HTTP ↔ Redis Streams ↔ PostgreSQL ↔ MinIO usando `testcontainers` (upload → sanitize → enqueue → SSE replay → download → delete). | `cargo test --test '*'` |
| **Concorrência / Race** | 10+ requisições paralelas disputando cota restante=1 (prova reserva única); reenvio com mesma `Idempotency-Key` (prova zero cobrança dupla); estorno automático em falha/timeout do worker. | `tokio::test` multi-thread |
| **Segurança / Negativos** | Anti-IDOR (`owner_subject` divergente retorna `404`), `inpaint` sem `ownershipAttestation` retorna `422`, image bombs/polyglots/truncados retornam `413`/`415`/`422`, verificação de remoção completa de EXIF/GPS. | `cargo test` + corpus sintético |
| **Fuzzing** | Parser de header e sanitizador de imagem contra entradas arbitrárias. | `cargo-fuzz` (noturno) |

### 2.2 Python Inference Worker (`services/inference-worker`)
| Tipo | Escopo Principal | Onde Roda |
| :--- | :--- | :--- |
| **Unitários & Matemática** | Cálculo de grade de *tiling* (`512px`, overlap `32px`), curva de *feathering*, projeção de ROI normalizado (`0..1`) para pixels originais, alinhamento múltiplo de 8 do `LaMa` e clamp de bordas. | CI padrão (CPU) |
| **Contratos (Stub)** | Consome jobs reais da fila em modo `stub`, valida schemas Pydantic, verifica publicação ordenada de `queued -> started -> progress -> completed`, testa `CUDA OOM` simulado gerando `job.failed` recuperável. | CI padrão (CPU) |
| **Regressão Visual / GPU** | Executa `BiRefNet`, `Real-ESRGAN`, `SwinIR` e `LaMa` reais em conjunto fixo de imagens sintéticas/licenciadas (domínio público/CC0 — **nunca** imagens de usuário). Mede métricas perceptuais com tolerância documentada. | Suite `gpu-regression` (pré-release / troca de modelo) |

**Métricas de Regressão Visual (Suite GPU):**
- **Upscale (`Real-ESRGAN` / `SwinIR`):** PSNR e SSIM em pares de referência + teste específico de ausência de *seams* (gradiente nas fronteiras de tiles abaixo de limiar definido).
- **Matting (`BiRefNet`):** IoU / erro médio absoluto (MAE) da máscara alpha em bordas finas + preservação exata de dimensões.
- **Inpainting (`LaMa` ROI):** Diferença **estritamente zero** nos pixels fora do patch ROI + LPIPS/SSIM dentro da máscara dentro da faixa esperada.

### 2.3 Frontend e CanvasEngine (`apps/web`)
| Tipo | Escopo Principal | Ferramenta |
| :--- | :--- | :--- |
| **Unitários** | Conversão de coordenadas (`viewport <-> proxy <-> normalizado 0..1`), histórico imutável de camadas, heurística de fallback WebGPU→server (`!navigator.gpu`, `deviceMemory < 4`, falha local), validação de chaves i18n (zero chaves faltando ou órfãs). | Vitest |
| **Componentes / API** | Upload, estados de erro (`402`, `413`, `422`, `429`), modal de `ownershipAttestation`, reconexão SSE com `Last-Event-ID`, renderização de `entitlements/me`. | Vitest + Testing Library + MSW |
| **E2E Desktop & Mobile** | Fluxo completo para remoção de fundo, upscale e limpeza ROI; comparação antes/depois; botão **Descartar Agora**; viewport mobile (`390×844`) simulando gestos touch, persistência de `jobId` após `reload()` e retomada de SSE. | Playwright |
| **Performance do Canvas** | Teste automatizado garantindo ausência de re-render React durante sequência de `pointermove`/`wheel` e medição de tempo médio de frame (< 16.6 ms em desktop). | Playwright trace / Vitest spy |

---

## 3. Critérios de Cobertura Mínima

| Área | Meta Mínima | Regra |
| :--- | :--- | :--- |
| `services/gateway` (validador de imagem, ledger, scheduler, auth/IDOR) | **>= 85%** de cobertura de linhas | Bloqueante para módulos críticos |
| `services/gateway` (geral) | **>= 75%** | Tendência não regressiva |
| `services/inference-worker` (tiling, ROI, contratos, erro/OOM) | **>= 80%** (em CPU/stub) | Bloqueante |
| `apps/web` (`canvas/`, `document/`, `runtime/`, `api/`) | **>= 80%** | Bloqueante |
| `apps/web` (E2E fluxos críticos desktop + mobile) | **100%** dos 3 fluxos MVP + descarte | Bloqueante em `main` / pré-release |

---

## 4. Fixtures e Higiene de Dados de Teste
- **Proibido** commitar imagens de usuários reais ou imagens protegidas por direitos autorais.
- Use exclusivamente imagens sintéticas geradas por código ou ativos **CC0 / domínio público** pequenos (`<= 100 KB` por arquivo no repositório) com origem registrada em `tests/fixtures/README.md`.
- Testes de *image bomb* devem usar payloads mínimos gerados com cabeçalhos sintéticos válidos (poucos kilobytes no Git) para não inflar o repositório.
