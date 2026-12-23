# Segurança e Rotinas de Testes de Segurança — `gdet`

> Arquitetura de defesa em profundidade, Threat Modeling (STRIDE) e rotinas contínuas de AppSec/DevSecOps para o **Graphic Designer Essential Tools (`gdet`)**.

---

## 1. Princípios de Segurança

1. **Zero Trust na Entrada:** Nenhum arquivo, header, `Content-Type`, coordenada ou `Idempotency-Key` vindo do cliente é confiável.
2. **Menor Privilégio e Blast Radius Mínimo:** O worker Python (única superfície com libs C/C++ de visão/PyTorch) nunca recebe bytes brutos da internet, não roda como root, não grava fora de `tmpfs` e possui **egress de rede ZERO**.
3. **Falha Segura (*Fail Closed*):** Falha na validação de assinatura, cota, `owner_subject` ou integridade de peso sempre bloqueia a operação sem vazar stack trace ou segredos.

---

## 2. Threat Modeling (STRIDE)

| Ameaça | Categoria STRIDE | Vetor de Ataque | Controle / Mitigação Obrigatória |
| :--- | :--- | :--- | :--- |
| **Image / Decompression Bomb** | DoS | PNG/WebP de poucos KB que declara dimensões absurdas (ex.: `60000×60000`) e esgota RAM ao decodificar. | Leitura apenas do cabeçalho no Rust Gateway; `checked_mul` de `width * height`; teto rígido por tier (`free`: 12 MP, `pro`: 36 MP) e corte de stream em bytes antes da alocação. |
| **Polyglot / Parser Exploit (estilo ImageMagick)** | Tampering / Elevation | Arquivo válido como imagem que embute HTML/JS/shellcode ou explora CVE em `libpng`/`OpenCV`/`Pillow`. | Lista permitida restrita (`PNG`, `JPEG`, `WebP`) por *magic bytes*; **decode memory-safe em Rust + re-encoding total** descartando metadados/trailing bytes. Worker Python **nunca** vê upload bruto. |
| **Path Traversal / Object Key Injection** | Tampering / Info Disclosure | Nome de arquivo `../../etc/passwd` ou caracteres de controle em chaves S3. | Nome original do cliente nunca é usado como chave. Chaves são geradas exclusivamente com UUIDv7/ULID opacos (`assets/<env>/<yyyy-mm-dd>/<uuid>.webp`). |
| **Estouro de VRAM / CUDA OOM DoS** | DoS | Imagens grandes ou máscaras repetidas causando queda em cascata dos workers GPU. | Teto de saída de upscale por tier, *tiling* obrigatório (`512px`), ROI crop no inpainting, limite de concorrência por sujeito e tratamento de `CUDA OOM` com estorno automático. |
| **SSRF (Server-Side Request Forgery)** | Spoofing / Info Disclosure | Usuário envia URL para o servidor "buscar" imagem em rede interna (`169.254.169.254`, Redis, etc.). | **Proibição arquitetural:** API não aceita URLs remotas para ingestão de imagens; apenas upload direto via stream. Além disso, worker tem egress zero. |
| **IDOR em Assets e Jobs** | Info Disclosure / Tampering | Usuário troca `assetId`/`jobId` na URL para baixar imagem de outro usuário ou deletar seu arquivo. | Todo recurso armazena `owner_subject`; `GET`/`DELETE`/SSE validam correspondência exata e retornam `404` (evita enumeração). |
| **Vazamento de URLs Assinadas** | Info Disclosure | URL pré-assinada do S3 vaza em logs, referer ou cache compartilhado. | Validade máxima de `5 min`, `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, e redação automática de query strings/URLs assinadas nos logs. |
| **Fraude de Cota / Race Condition no Ledger** | Tampering / Financial DoS | Disparar 20 `POST /api/v1/jobs` simultâneos para burlar cota `free` ou duplicar jobs. | Reserva atômica transacional no PostgreSQL (`CHECK (used + reserved <= limit)` + lock), `Idempotency-Key` obrigatório e rate limit distribuído em Redis. |
| **Abuso de API / DDoS / Scraping** | DoS | Enxurrada de uploads ou jobs gratuitos travando a fila e disparando custo de GPU. | Rate limit em camada edge + Rust Gateway (`tower_governor`/Redis) por IP-hash e sujeito; WFQ `4:1` protegendo `jobs:priority`; *circuit breaker* de orçamento diário global para tier `free`. |
| **Adulteração de Pesos / Supply Chain** | Tampering | Peso de modelo corrompido ou comprometido (ex.: ataque via `pickle` malicioso). | Preferir `safetensors`/ONNX; zero download em runtime; validação de hash **SHA-256** fixado na configuração antes de iniciar consumo da fila. |
| **Cross-Site Scripting (XSS) via SVG/HTML** | Tampering | Upload de SVG malicioso servido no mesmo domínio. | **SVG não é aceito no MVP** como upload raster de IA; todos os downloads usam `Content-Disposition: attachment` (quando download), `X-Content-Type-Options: nosniff` e CSP rígida. |

---

## 3. Controles de Defesa em Profundidade

### 3.1 Validação Estrita de Uploads (Rust Gateway)
1. Corte imediato de `Content-Length` e contador acumulativo durante leitura em streaming (`free`: 15 MB, `pro`: 50 MB).
2. Verificação de *magic bytes* reais (PNG `\x89PNG\r\n\x1a\n`, JPEG `\xFF\xD8\xFF`, WebP `RIFF....WEBP`).
3. Leitura apenas do header de dimensões e validação com aritmética checada (`width >= 16 && height >= 16`, `width <= max_dim`, `height <= max_dim`, `width * height <= max_pixels`).
4. Decodificação sob `spawn_blocking` com semáforo de concorrência e timeout rígido (ex.: `10s`).
5. Re-encoding limpo para WebP/PNG (remove EXIF, GPS, IPTC, XMP, perfis estranhos e trailing bytes).

### 3.2 Hardening e Sandboxing do Worker Python
- Container baseado em imagem mínima sem compiladores nem shell desnecessário em produção.
- Execução como usuário não-root (`UID >= 10001`), `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`.
- `tmpfs` limitado em tamanho (`size` e `noexec,nosuid,nodev`) para scratch temporário.
- Política de rede (`NetworkPolicy` / firewall): saída liberada **apenas** para endpoints internos do broker (Redis/NATS) e storage efêmero (S3 privado); **egress público bloqueado (0.0.0.0/0 negado)**.
- Limites rígidos de CPU, RAM e timeout por job.

### 3.3 Hardening HTTP e Frontend
- `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
- **Content Security Policy (CSP)** estrita (sem `unsafe-inline` em scripts; `worker-src 'self' blob:` apenas se necessário para `OffscreenCanvas`/WASM).
- Cookies de sessão com `HttpOnly; Secure; SameSite=Lax`.
- CORS restrito explicitamente às origens do ambiente (`staging` / `production`).

---

## 4. Rotinas Obrigatórias de Testes de Segurança (CI/CD)

| Camada | Ferramenta / Rotina | Frequência | Critério de Bloqueio |
| :--- | :--- | :--- | :--- |
| **Rust Deps & Licenças** | `cargo audit` + `cargo deny check` | Todo PR + diário | Falha em CVE alta/crítica ou licença proibida |
| **Python Deps** | `pip-audit` (lockfile fixado com hashes) | Todo PR + diário | Falha em CVE alta/crítica |
| **Frontend Deps** | `npm audit --audit-level=high` (ou `pnpm audit`) | Todo PR + diário | Falha em CVE alta/crítica |
| **SAST Multi-linguagem** | Semgrep / CodeQL + `clippy` + `ruff` (`S` bandit rules) | Todo PR | Zero alertas críticos/altos sem triagem |
| **Container Scan** | Trivy (imagens Gateway e Worker) | Build de release / staging | Falha em CVE crítica com fix disponível |
| **Secret Scanning** | Gitleaks (histórico e PR) | Todo PR + pre-commit | Bloqueio absoluto em qualquer segredo detectado |
| **Fuzzing de Parsers** | `cargo-fuzz` no validador/header/decode de imagem | Noturno + alterações no decoder | Zero panics, OOMs ou travamentos em corpus de fuzz |
| **DAST** | OWASP ZAP baseline contra ambiente `staging` | Pré-release | Zero achados altos não mitigados |
| **Corpus Malicioso Fixo** | Testes de regressão em `tests/security_fixtures/` (bomb, polyglot, truncado, EXIF GPS) | Todo PR no `cargo test` | 100% rejeitados ou sanitizados conforme esperado |

---

## 5. Resposta a Incidentes e Divulgação Responsável
- Publicar contato `security@...` (política `/.well-known/security.txt`) antes do lançamento público.
- Em caso de pico anômalo de custo GPU ou abuso ativo: acionar *kill switch* via variável de ambiente para pausar `jobs:standard` ou reduzir teto global sem derrubar `jobs:priority` nem o app.
- Rotacionar imediatamente segredos, salts de IP e credenciais de storage caso haja suspeita de exposição.
