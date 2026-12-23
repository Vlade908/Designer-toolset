# ADR-0006: Modelo SaaS Freemium, Ledger Atômico de Cotas e Prioridade de Fila

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / Produto / Segurança Financeira

## Contexto

Para manter a missão de oferecer ferramentas de alta qualidade gratuitas sem inviabilizar os custos de GPU, o **Graphic Designer Essential Tools (`gdet`)** deve nascer preparado como **SaaS Freemium** sustentável: uma camada gratuita generosa (`free`) coexistindo com planos pagos (`pro` e futuro `studio`) que desbloqueiam maior cota, prioridade na fila, resoluções/upscales maiores e lotes futuros.

Sem controles atômicos desde o Dia 1, surgem três riscos graves:
1. **Fraude de cota por concorrência:** requisições paralelas ultrapassando o limite diário/mensal.
2. **Cobrança injusta / perda de cota:** falha ou `CUDA OOM` no worker debitando o usuário sem entregar resultado.
3. **Degradação da experiência paga:** picos virais no tier `free` travando assinantes `pro` em uma fila FIFO única.

## Decisão

1. **Identidade e Tiers Parametrizados (Sem Hardcode):**
   - O Rust Gateway implementa a camada de **Identidade + Entitlements + Ledger** desde a Fase 0 (mesmo antes da integração real de billing na Fase 4).
   - Limites de `free`, `pro` e futuro `studio` (cotas diárias/mensais, MB, MP de entrada/saída, fatores de upscale, concorrência e fila) são carregados de **configuração externa** e expostos ao frontend exclusivamente via `GET /api/v1/entitlements/me`.
   - Valores iniciais de referência:
     - `free`: 15 jobs/dia (server-side), 12 MP / 15 MB, upscale 2x (4x até 16 MP saída), concorrência 1, fila `jobs:standard`.
     - `pro`: 600 jobs/mês, 36 MP / 50 MB, upscale 2x/4x até 64 MP saída, concorrência 3, fila `jobs:priority`.
     - `studio` *(futuro)*: limites de equipe/lotes maiores, fila `jobs:priority`.
2. **Ledger Atômico e Idempotente:**
   - Todo `POST /api/v1/jobs` exige header `Idempotency-Key` (evita duplicação em reenvios móveis).
   - Máquina de estados persistida no PostgreSQL: **`reserved -> committed | refunded`**.
   - A reserva (`reserved`) ocorre em transação atômica com *row-level lock* / constraint antes de publicar na fila.
   - Somente `job.completed` transiciona para `committed`. Qualquer `job.failed`, timeout, `CUDA OOM` ou job órfão (via *sweeper*) transiciona automaticamente para **`refunded`** de forma idempotente.
3. **Prioridade de Fila com Anti-Starvation (*Weighted Fair Queuing*):**
   - Duas filas no Redis Streams/NATS: `jobs:priority` e `jobs:standard`.
   - Os workers drenam com proporção configurável **`4:1`** (4 jobs `priority` para cada 1 `standard` quando ambas têm carga; sem espera se uma estiver vazia).
4. **Kill Switch de Orçamento:**
   - Variável/flag operacional permite pausar temporariamente `jobs:standard` ou reduzir o teto global do tier `free` em ataques ou picos anômalos, preservando `jobs:priority` e execução local WebGPU (Fase 4).

## Alternativas Avaliadas

- **Debitar cota apenas após `job.completed`:** Permite abuso trivial com rajadas paralelas enquanto jobs ainda estão rodando.
- **Fila FIFO única para todos os usuários:** Degrada assinantes pagos durante picos de uso gratuito, destruindo a proposta de valor do SaaS.
- **Hardcode de limites no frontend/backend:** Dificulta ajustes rápidos de custo unitário de GPU e testes A/B de planos.

## Consequências

### Positivas
- Sustentabilidade financeira estrutural sem sacrificar a utilidade do plano gratuito.
- Garantia forte contra cobrança dupla e perda de cota por falhas internas.
- Assinantes `pro` protegidos de picos gratuitos sem condenar usuários `free` à inanição (*starvation*).

### Negativas
- Exige banco relacional (PostgreSQL) já na Fase 0 para transação atômica do ledger e reconciliação de reservas expiradas.
- Aumenta ligeramente a complexidade do consumidor de fila no worker (WFQ).

## Critérios de Revisão

Ajustar proporção WFQ (`4:1`) e limites dos planos com base em telemetria real de custo GPU/job, taxa de conversão e latência p95 por fila após o lançamento do MVP.
