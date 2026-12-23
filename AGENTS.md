# AGENTS.md — Graphic Designer Essential Tools (`gdet`)

> Ponto de entrada obrigatório para qualquer agente de IA ou engenheiro atuando neste repositório.

Antes de propor arquitetura, editar arquivos ou escrever código, leia nesta ordem:

1. [`.ai-context/RULES.md`](.ai-context/RULES.md) — Regras inegociáveis e anti-padrões bloqueantes.
2. [`.ai-context/ARCHITECTURE_SNAPSHOT.md`](.ai-context/ARCHITECTURE_SNAPSHOT.md) — Snapshot compacto da topologia, contratos `/api/v1`, schema de camadas, modelos e ADRs.
3. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) e [`docs/adrs/`](docs/adrs/) — Decisões arquiteturais completas.
4. Skills do projeto em `.agents/skills/` (ativar conforme o domínio da tarefa):
   - `gdet-systems-architect` — Fronteiras Rust/Python/Web, contratos, schema em camadas, filas e `CanvasEngine`.
   - `gdet-cv-inference` — Modelos open-source, licenças, *tiling*, ROI *crop-and-composite*, VRAM e WebGPU.
   - `gdet-appsec-lgpd` — STRIDE, sanitização de uploads, isolamento sem egress, LGPD e LDA/DMCA.
   - `gdet-qa-testing` — Pirâmide de testes, stub sem GPU no CI, SSIM/PSNR, concorrência do ledger e E2E mobile.
   - `gdet-ai-governance` — Sincronia entre código, ADRs, `.ai-context/`, skills e `docs/ROADMAP.md`.

## Invariantes Críticos (Resumo Rápido)

1. **Zero código fora de escopo:** Nunca adicione código que viole um ADR aceito sem propor um novo ADR primeiro.
2. **Rust sanitiza, Python nunca vê upload bruto:** Todo arquivo passa por validação de *magic bytes*, teto de pixels e *re-encoding* em Rust (remoção total de EXIF/GPS/IPTC/XMP) antes de ir ao storage efêmero ou à fila.
3. **Worker Python isolado e sem egress:** Usuário não-root, *rootfs* somente leitura, sem porta HTTP pública e saída de rede zero.
4. **Licenças estritamente permissivas:** Permitidos `BiRefNet` (MIT), `Real-ESRGAN` (BSD-3-Clause), `SwinIR` (Apache-2.0) e `LaMa` (Apache-2.0). **`BRIA RMBG 1.4/2.0` é proibido** (CC-BY-NC 4.0 incompatível com SaaS Freemium).
5. **Inpainting como "Remoção de Objetos / Limpeza (Inpainting)":** Exigir `ownershipAttestation` explícito e nunca comercializar como removedor de marcas d'água de terceiros.
6. **Camadas imutáveis (`schemaVersion: "1.0"`):** Nenhuma operação de IA sobrescreve a imagem fonte. Remoção de fundo produz máscara/alpha não destrutiva; inpainting produz camada `patch` via ROI; upscale produz nova camada/revisão com transformação explícita.
7. **SaaS Freemium parametrizado + Ledger Atômico:** Tiers (`free`, `pro`, futuro `studio`), cotas e filas (`jobs:priority` / `jobs:standard` com WFQ `4:1`) vêm de configuração externa. Toda criação de job exige `Idempotency-Key` e reserva atômica (`reserved -> committed | refunded`) com estorno automático em falha.
8. **First-Class Mobile e Hardware Modesto:** Server-side é padrão em hardware limitado ou mobile; `CanvasEngine` opera sobre proxy (`1280px` mobile / `2048px` desktop) fora do ciclo de re-render do React; máscaras e ROIs trafegam normalizados (`0.0..1.0`); SSE reconecta com `Last-Event-ID`.
9. **Zero strings hardcoded & Estética Utilitária:** Toda copy de UI vem do catálogo i18n tipado. UI minimalista de alto contraste, sem gradientes azul-roxo genéricos e sem ícones decorativos.
10. **Privacidade efêmera:** TTL padrão de 30 minutos no storage efêmero, zero treinamento com imagens de usuários e zero conteúdo de imagem/URL assinada em logs.

## Mapa de Documentação

| Documento | Conteúdo Principal |
| :--- | :--- |
| [`docs/MANIFESTO.md`](docs/MANIFESTO.md) | Propósito, missão freemium, princípios e comportamento ponta a ponta. |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Diagramas, contratos `/api/v1`, schema de camadas, filas e estratégia híbrida. |
| [`docs/GUIDELINES.md`](docs/GUIDELINES.md) | Convenções Rust/Python/TS, performance do canvas, mobile touch UX e UI/a11y. |
| [`docs/DATA_AND_PRIVACY.md`](docs/DATA_AND_PRIVACY.md) | Mapa de dados, retenção efêmera, LGPD e termos legais de inpainting. |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Threat model STRIDE, defesa em profundidade e rotinas SecOps no CI. |
| [`docs/TESTING.md`](docs/TESTING.md) | Pirâmide de testes, stub sem GPU no CI, SSIM/PSNR, fuzzing e E2E mobile. |
| [`docs/WORKFLOW.md`](docs/WORKFLOW.md) | Branches, Conventional Commits, PR checklist, ambientes e Docker Compose. |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Plano faseado (Fases 0 a 5) com dependências, critérios de aceite e riscos. |
| [`docs/adrs/`](docs/adrs/) | `ADR-0001` a `ADR-0007` documentando cada decisão estrutural. |

## Governança de `.ai-context/`

- **Versionados no Git:** `.ai-context/RULES.md` e `.ai-context/ARCHITECTURE_SNAPSHOT.md`.
- **Ignorados no Git:** Tudo dentro de `.ai-context/local/` (notas de sessão, diagnósticos temporários, logs locais).
