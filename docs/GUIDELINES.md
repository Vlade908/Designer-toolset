# Diretrizes e Regras de Implementação — `gdet`

> Convenções técnicas, padrões de performance, regras de UI/UX e acessibilidade para **Rust**, **Python** e **TypeScript/Frontend**.

---

## 1. Convenções para Rust (`services/gateway`)

- **Estrutura Modular:** Separar claramente `domain/` (entidades, ledger, schema, erros), `ports/` (traits de storage, fila, repositório, relógio), `adapters/` (S3/MinIO, Redis Streams, PostgreSQL, decoder/encoder de imagem) e `http/` (rotas Axum, extratores, SSE, middleware).
- **Tratamento de Erros:** Use `thiserror` para erros de domínio mapeáveis para HTTP (`400`, `402`, `403`, `404`, `413`, `415`, `422`, `429`, `500`, `503`). `unwrap()`, `expect()` e `panic!()` são proibidos fora de testes e inicialização de constantes validadas.
- **Lints Obrigatórios:** `cargo fmt --check` e `cargo clippy --all-targets -- -D warnings`. Evite casts silenciosos (`as`) em cálculos de dimensões/bytes — use `usize::try_from` e `checked_mul`.
- **Concorrência & Memória:**
  - Uploads em streaming via `BodyDataStream` com contador acumulativo de bytes e corte imediato ao exceder `maxUploadBytes`.
  - Decodificação/re-encoding de imagens dentro de `tokio::task::spawn_blocking` protegido por `Semaphore` dimensionado para CPU/RAM do host (evita *thread starvation* e OOM por rajada).
  - Buffers temporários liberados assim que enviados ao storage efêmero (RAII).
- **Observabilidade:** Tracing estruturado (`tracing` + `tracing-subscriber` JSON), `request_id` propagado em todas as spans e métricas Prometheus/OTel sem rótulos de alta cardinalidade (nunca usar `jobId`, `assetId` ou IP como label de métrica).

---

## 2. Convenções para Python (`services/inference-worker`)

- **Escopo Estrito:** Apenas orquestração de fila interna, carregamento/verificação de pesos, pré/pós-processamento de tensores e inferência dos modelos. Nenhuma regra de negócio, cobrança ou validação de usuário.
- **Tipagem e Estilo:** Python 3.11+, `ruff check`, `ruff format --check` e `mypy --strict` nas interfaces de contrato/jobs. Modelos de mensagem validados com Pydantic v2.
- **Gerenciamento de GPU e VRAM:**
  - Sempre execute inferência dentro de `with torch.inference_mode():` (ou sessão ONNX com `enable_mem_pattern` e limite de arena).
  - Carregue modelos **uma vez** no startup (com verificação de SHA-256 dos pesos) e mantenha pool/lock por modelo compatível com a VRAM disponível.
  - Em `upscale`, aplique **tiling obrigatório** (`tile_size=512`, `tile_overlap=32`) com janela de *feathering* linear/cosseno para eliminar bordas visíveis.
  - Em `inpaint`, recorte apenas a *bounding box* da máscara expandida (`padding=128px`), alinhe dimensões ao múltiplo exigido pelo `LaMa` (múltiplo de 8) e devolva apenas o **patch** com `offset` e `boundingBox` reais.
  - Em exceções `torch.cuda.OutOfMemoryError`, execute `torch.cuda.empty_cache()` / `gc.collect()`, marque o job como `job.failed` com código `INFERENCE_OOM` (acionando estorno automático) e mantenha o worker saudável (ou recicle limpo se estado CUDA estiver corrompido).
- **Higiene de Segurança:** Nunca invoque `subprocess` com strings dinâmicas, nunca use `pickle.load` fora de checkpoints confiáveis verificados por SHA-256 (prefira `safetensors`/ONNX sempre que disponível) e nunca habilite acesso de rede em runtime.

---

## 3. Convenções para TypeScript e Frontend (`apps/web`)

- **Stack:** Vite + React + TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) + Tailwind CSS.
- **Organização por Domínio:**
  - `src/canvas/` — `CanvasEngine` puro em TS (sem imports de React), gerenciamento de proxy, `ImageBitmap`, pan/zoom, pincel de máscara, gestos touch e lupa (*loupe*).
  - `src/document/` — Modelo imutável `Document`/`Layer`/`AssetRef` (`schemaVersion: "1.0"`), comandos de histórico (*undo/redo*) e serialização normalizada.
  - `src/runtime/` — Contrato de execução (`server` vs `local_webgpu`), detector heurístico de hardware modesto e fallback silencioso.
  - `src/api/` — Cliente HTTP tipado, streaming de upload, gerenciador SSE com `Last-Event-ID` e persistência temporária de `jobId`.
  - `src/i18n/` — Catálogos tipados (`pt-BR` inicial, preparado para `en`).
  - `src/components/` — UI declarativa leve, acessível e desacoplada da renderização de frames.

### Regras de Performance do Canvas
- **Zero re-render por frame:** Eventos `pointermove`, `wheel`, `touchmove` e `requestAnimationFrame` atualizam apenas variáveis internas mutáveis do `CanvasEngine` e pintam diretamente em Canvas 2D / `OffscreenCanvas`.
- **Comunicação unidirecional:** O React apenas dispara comandos imperativos (`engine.setTool()`, `engine.setBrushSize()`, `engine.fitToScreen()`) e recebe eventos *throttled* (ex.: nível de zoom arredondado ou estado `hasMaskStrokes`).
- **Uso de Proxy e Descarte de Bitmaps:** Imagens no canvas usam `ImageBitmap` redimensionado para o limite do proxy (`1280px` mobile / `2048px` desktop). Sempre chame `bitmap.close()` ao trocar ou descartar imagem/camada para evitar vazamento de memória GPU/RAM.
- **Coordenadas:** Toda API interna que cruza fronteira de documento ou rede usa coordenadas normalizadas `0.0..1.0` com precisão de ponto flutuante e *clamp* explícito.

### Regras de Mobile UX & Touch
- `touch-action: none` na superfície do canvas para impedir *scroll* ou *bounce* do navegador durante a pintura.
- **Gestos nativos:**
  - 1 dedo (modo pincel): desenha/apaga máscara.
  - 2 dedos: *pinch-to-zoom* e *pan* simultâneos.
  - Modo `view`: 1 dedo faz pan.
- **Offset Visual / Lupa (*Loupe*):** Ao pintar com toque, renderize uma lupa flutuante com retículo deslocada `~64–80px` acima do ponto de contato (invertendo para baixo próximo ao topo da tela) para que o dedo nunca tape a área sendo mascarada.
- **Ergonomia de Polegar:** Área mínima de toque de `44x44px` em botões, barra de ações inferior em viewports móveis e *bottom sheet* compacto para opções de modelo/escala.

---

## 4. Diretrizes de UI, Design System e Acessibilidade

- **Direção Visual:** Utilitária e minimalista de alto contraste (inspirada em **Linear**, **Vercel** e **Apple Health**). Superfícies neutras (`#0A0A0B` / `#141416` no escuro; `#FAFAFA` / `#FFFFFF` no claro), bordas sutis de `1px`, foco máximo no conteúdo visual da imagem.
- **Restrições Estéticas:** Zero gradientes azul-roxo genéricos, zero vidro fosco excessivo em superfícies de alta frequência, zero ícones decorativos sem rótulo/função.
- **Tipografia e Contraste:** Fonte sans limpa para controles e monoespaçada para dimensões/porcentagens/MB/MS; contraste mínimo **4.5:1** para texto normal e **3:1** para elementos gráficos (WCAG 2.1 AA).
- **Zero Strings Hardcoded:** Qualquer literal de interface, `placeholder`, `aria-label`, `title`, status de job ou aviso legal deve vir da função `t("namespace.key")`.
- **Estados Claros:** Todo componente assíncrono implementa explicitamente estados de *idle*, *loading*, *empty*, *error* (com código traduzido e próxima ação) e *quota/limit* (`402`/`429`).
- **Navegação por Teclado:** Atalhos documentados (`Espaço` = pan, `[` / `]` = tamanho do pincel, `Ctrl/Cmd+Z` = desfazer, `\` = alternar antes/depois) com `focus-visible` nítido.
