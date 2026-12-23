# RULES.md — Regras Persistentes de Engenharia e Governança para IA

> Este arquivo é **versionado no Git** e define regras obrigatórias para humanos e agentes de IA no repositório **Graphic Designer Essential Tools (`gdet`)**. Em caso de conflito entre conveniência local e estas regras, **estas regras vencem**. Para alterá-las, atualize o ADR correspondente e submeta em PR.

---

## 1. Regras de Arquitetura e Contratos

- **R-ARCH-01 (Separação de Responsabilidades):** `services/gateway` (Rust) é o único ponto público de entrada para API, autenticação, cotas, validação/sanitização de imagem, storage efêmero, fila e SSE. `services/inference-worker` (Python) não expõe portas HTTP públicas e não conversa diretamente com o navegador.
- **R-ARCH-02 (Zero Mutação Destrutiva):** Toda operação de IA deve produzir um novo artefato/camada imutável no `Document` (`schemaVersion: "1.0"`). É proibido sobrescrever o `assetId` da imagem original.
- **R-ARCH-03 (Coordenadas Normalizadas):** Máscaras e ROIs enviados do frontend para o gateway devem usar espaço normalizado `[0.0, 1.0]`. O servidor converte para pixels na resolução original. Nunca assuma que a resolução do proxy do canvas é a resolução final.
- **R-ARCH-04 (Contratos Versionados):** Todas as rotas HTTP vivem sob `/api/v1`. Alterações incompatíveis exigem nova versão de rota (`/api/v2`) ou campo opcional retrocompatível + atualização de `docs/ARCHITECTURE.md` e `ADR`.
- **R-ARCH-05 (Estratégia Híbrida desde o Dia 1):** Todo contrato de job aceita `executionMode: "server" | "local_webgpu" | "auto"`. Nas Fases 1–3, a execução efetiva padrão é `"server"`; na Fase 4, `"local_webgpu"` entra como otimização progressiva sem quebrar clientes nem contratos.
- **R-ARCH-06 (ADR Obrigatório):** Mudanças de framework, broker de fila, storage, modelo de IA, schema de camadas, estratégia de cotas ou runtime de inferência exigem novo ADR em `docs/adrs/`.

---

## 2. Regras para Rust (`services/gateway`)

- **R-RUST-01 (Segurança de Memória e Erros):** Proibido `unwrap()`, `expect()` ou `panic!()` em caminhos de requisição HTTP/fila. Use `Result` tipado com `thiserror` nas fronteiras de domínio e `anyhow` apenas no bootstrap/binário.
- **R-RUST-02 (Qualidade Estática):** Todo código deve passar em `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` (habilitando lints `pedantic` selecionados sem desabilitar verificações de overflow/cast).
- **R-RUST-03 (Streaming e Limite de Memória):** Uploads não podem carregar o body inteiro sem limite em `Vec<u8>`. Enforce `Content-Length` + stream com corte rígido em bytes conforme tier (`free`: 15 MB, `pro`: 50 MB).
- **R-RUST-04 (Decode Seguro):** Antes de alocar buffer de pixels, leia apenas o cabeçalho, valide *magic bytes*, verifique `width <= max_dim`, `height <= max_dim` e `width * height <= max_pixels`. Use aritmética checada (`checked_mul`).
- **R-RUST-05 (Re-encoding Sanitizador):** Sempre re-codifique a imagem decodificada para PNG/WebP limpo, descartando 100% de EXIF, GPS, IPTC, XMP, comentários e trailing bytes (anti-polyglot).
- **R-RUST-06 (Anti-IDOR):** Todo acesso a `GET/DELETE /api/v1/assets/{id}` e `GET /api/v1/jobs/{id}(/events)` deve validar `owner_subject`. Não exponha índices sequenciais — use UUIDv7/v4 ou ULID opacos.
- **R-RUST-07 (Sem Bloqueio do Runtime Async):** Operações CPU-bound (decode/encode/blend) devem rodar em `tokio::task::spawn_blocking` com semáforo de concorrência explícito.

---

## 3. Regras para Python (`services/inference-worker`)

- **R-PY-01 (Isolamento Estrito):** O worker executa como usuário não-root, *rootfs* read-only (exceto diretório temporário em RAM/tmpfs com limite), sem porta pública e com **egress de rede ZERO**.
- **R-PY-02 (Nunca Ler Upload Bruto):** O worker lê exclusivamente o artefato já sanitizado pelo Rust Gateway no storage efêmero.
- **R-PY-03 (Integridade de Pesos):** Nenhum download de modelo em runtime. Pesos residem em volume/imagem provisionada e devem ter hash SHA-256 verificado na inicialização do worker antes de aceitar jobs.
- **R-PY-04 (Licenças Permissivas Apenas):** Permitidos: `BiRefNet` (MIT), `Real-ESRGAN` (BSD-3-Clause), `SwinIR` (Apache-2.0), `LaMa` (Apache-2.0). Proibido adicionar `BRIA RMBG` (CC-BY-NC 4.0) ou qualquer peso GPL/AGPL/NC sem aprovação jurídica e ADR.
- **R-PY-05 (Determinismo de VRAM):** Use `torch.inference_mode()` (ou sessão ONNX com arena limitada), *tiling* obrigatório no upscale (`tile_size=512`, `tile_overlap=32`) e ROI *crop-and-composite* no inpainting (`padding=128px`). Libere tensores intermediários e trate `torch.cuda.OutOfMemoryError` com falha controlada que dispara estorno automático da cota no gateway.
- **R-PY-06 (Tipagem e Lint):** Obrigatório passar em `ruff check`, `ruff format --check` e `mypy --strict` nos módulos de domínio/contrato.

---

## 4. Regras para Frontend (`apps/web`)

- **R-FE-01 (Canvas Fora do React):** `CanvasEngine` é TypeScript puro usando Canvas 2D / `OffscreenCanvas` / `ImageBitmap`. Pan, zoom, traço de pincel e comparador antes/depois **não podem** disparar `setState` por frame (meta: 60 FPS no desktop e mobile).
- **R-FE-02 (Proxy Obrigatório):** O canvas edita sobre proxy redimensionado (`<= 1280px` em mobile/baixa RAM; `<= 2048px` em desktop). A imagem original em alta resolução nunca é mantida decodificada sem necessidade na memória da aba.
- **R-FE-03 (Fallback Mobile e Hardware Modesto):** Detecte `!navigator.gpu`, `deviceMemory < 4`, dispositivo móvel ou falha/OOM/TDR local e direcione silenciosamente para `"server"`, exibindo seletor manual discreto apenas onde suportado.
- **R-FE-04 (Touch UX First-Class):** Suporte obrigatório a *pinch-to-zoom*, pan com 2 dedos, pincel com 1 dedo e offset visual/lupa (*loupe*) acima do ponto de toque para não cobrir a máscara.
- **R-FE-05 (Resiliência SSE):** Persista `jobId` e metadados mínimos em `IndexedDB`/`sessionStorage` para sobreviver a troca de aba ou bloqueio de tela. Reconecte SSE usando `Last-Event-ID` com backoff exponencial.
- **R-FE-06 (Zero Strings Hardcoded):** Todo texto visível, rótulo `aria-*`, mensagem de erro e aviso legal deve vir do catálogo i18n tipado.
- **R-FE-07 (Estética Utilitária):** Design minimalista, alto contraste (WCAG AA mínimo), tema escuro neutro e claro técnico. Proibido gradientes azul-roxo genéricos e ícones puramente decorativos.
- **R-FE-08 (Zero Segredos/Regras de Cota Hardcoded):** O frontend nunca decide autorização ou limites de tier por conta própria; consulta `GET /api/v1/entitlements/me` e trata respostas `402`/`429` com transparência.

---

## 5. Regras de SaaS Freemium e Ledger de Cotas

- **R-SAAS-01 (Configuração Externa):** Limites dos tiers (`free`, `pro`, `studio`) — cotas diárias/mensais, megapixels, MB, escala de upscale e peso de fila — devem residir em configuração externa versionada/env, nunca em constantes espalhadas no código.
- **R-SAAS-02 (Ledger Atômico e Idempotente):** Todo `POST /api/v1/jobs` exige `Idempotency-Key`. A reserva no ledger ocorre atomicamente (`reserved`) antes de publicar na fila.
- **R-SAAS-03 (Estorno Automático Garantido):** Apenas `job.completed` converte `reserved -> committed`. Qualquer `job.failed`, timeout ou erro interno converte `reserved -> refunded` de forma idempotente (nunca cobrar 2x nem perder cota por falha do servidor).
- **R-SAAS-04 (Anti-Starvation de Fila):** Workers consomem `jobs:priority` e `jobs:standard` via *Weighted Fair Queuing* (`4:1` configurável). Picos de `free` não travam `pro`, e carga de `pro` não pode paralisar indefinidamente o `free`.

---

## 6. Regras de Segurança, Privacidade e Conformidade Legal

- **R-SEC-01 (TTL Efêmero de 30 min):** Todo asset temporário recebe expiração automática (padrão 30 min, faixa 15–30 min por ambiente) e deve ser deletado imediatamente se o usuário acionar `DELETE /api/v1/assets/{assetId}`.
- **R-SEC-02 (Zero Dados Sensíveis em Logs):** Proibido logar bytes de imagem, base64, máscaras, URLs assinadas, tokens de sessão ou IPs brutos sem anonimização/rotação.
- **R-SEC-03 (Zero Treinamento):** Imagens de usuários nunca entram em pipelines de treinamento, fine-tuning ou datasets de regressão.
- **R-SEC-04 (Conformidade Inpainting):** A ferramenta de inpainting deve ser sempre denominada **"Remoção de Objetos / Limpeza (Inpainting)"**. Submissão exige `ownershipAttestation: true` (aceite de titularidade/autorização) e respeita rate-limit anti-abuso reforçado (blindagem contra LDA Lei nº 9.610/98 art. 107 e DMCA §1202).
- **R-SEC-05 (Auditoria de Dependências):** Nenhuma dependência nova pode entrar sem licença compatível e aprovação em `cargo audit`/`cargo deny`, `pip-audit` e `npm audit`.

---

## 7. Anti-Racionalizações Bloqueantes

| Desculpa Comum | Por que é Bloqueada |
| :--- | :--- |
| "Só no MVP vou mandar o upload direto pro Python para ser mais rápido." | Violação direta de `R-ARCH-01` e `R-PY-02`. Expõe parsers C/C++ a *image bombs* e *polyglots*. |
| "Vou usar `BRIA RMBG` porque o recorte é bom." | Violação de `R-PY-04`. Licença CC-BY-NC 4.0 inviabiliza SaaS Freemium e gera passivo jurídico. |
| "Vou guardar a máscara e o pan/zoom no `useState` do React." | Violação de `R-FE-01`. Derruba FPS em mobile e PCs modestos. |
| "Depois eu adiciono i18n / `Idempotency-Key` / `Last-Event-ID`." | Gera dívida estrutural imediata em acessibilidade, cobrança justa e resiliência móvel. |
| "Vou debitar a cota depois que o job terminar para simplificar." | Abre janela de corrida (*race condition*) permitindo bypass de cotas com requisições paralelas. |
| "É só um `TODO` rápido no `docs/` ou uma constante fixa de 15 jobs." | Proibido hardcode de regras de tier (`R-SAAS-01`) e pendências não rastreadas no `ROADMAP.md`. |
