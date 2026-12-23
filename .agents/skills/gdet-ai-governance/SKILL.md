---
name: gdet-ai-governance
description: "Use when updating AGENTS.md, .ai-context rules or snapshots, ADRs, roadmap entries, project skills, or auditing repository documentation drift in GDET."
metadata:
  category: discipline
  triggers: governance, documentation, ai-context, rules, agents-md, roadmap, skill-update, drift
---

# GDET AI Governance & Documentation

Skill de governança de documentação, regras persistentes e alinhamento para agentes de IA no **Graphic Designer Essential Tools (`gdet`)**.

## O que esta skill decide

1. **Separação de contexto Git:** O que é governança versionada (`.ai-context/RULES.md`, `.ai-context/ARCHITECTURE_SNAPSHOT.md`, `AGENTS.md`, `.agents/skills/`, `docs/`) vs. o que permanece local e ignorado (`.ai-context/local/`).
2. **Fonte única de verdade (SSOT):** Sincronia entre `docs/ARCHITECTURE.md`, `docs/adrs/`, `.ai-context/ARCHITECTURE_SNAPSHOT.md` e `docs/ROADMAP.md`.
3. **Padrão de criação/atualização de skills:** Estrutura YAML, triggers claros, critérios verificáveis e anti-padrões objetivos dentro de `.agents/skills/`.
4. **Rastreabilidade de mudanças:** Vinculação de PRs com ADRs, fases do roadmap e decisões de segurança/privacidade.

## Critérios de qualidade obrigatórios

- Todo arquivo de documentação deve ser objetivo, técnico, em `pt-BR` (preservando identificadores técnicos em inglês) e sem placeholders (`TODO`, `TBD`).
- Nunca inserir segredos, credenciais, URLs privadas de staging/produção ou dados reais de usuários em arquivos versionados.
- Qualquer mudança de contrato `/api/v1`, modelo de IA, limite de tier ou TTL de retenção deve atualizar no mesmo PR: `docs/ARCHITECTURE.md`, `.ai-context/ARCHITECTURE_SNAPSHOT.md` e o ADR correspondente.
- Skills em `.agents/skills/<nome>/SKILL.md` devem manter `name` idêntico ao nome do diretório, `description` iniciando com `"Use when..."` e ao menos 3 `metadata.triggers`.

## Checklist de revisão

- [ ] `.ai-context/local/` continua ignorado no `.gitignore` (apenas `.gitkeep` versionado)?
- [ ] Todos os links relativos entre `AGENTS.md`, `.ai-context/` e `docs/` apontam para arquivos existentes?
- [ ] Os invariantes (TTL 30 min, `BRIA RMBG` proibido, `ownershipAttestation`, WFQ `4:1`, proxy `1280px`/`2048px`) estão consistentes entre todos os documentos?
- [ ] O tamanho de `.ai-context/ARCHITECTURE_SNAPSHOT.md` permanece enxuto para leitura rápida em início de sessão?

## Anti-padrões bloqueantes

- Duplicar documentação longa inteira dentro de `AGENTS.md` em vez de referenciar `docs/` e `.ai-context/`.
- Alterar uma decisão arquitetural em código sem atualizar o snapshot e o ADR correspondente.
- Commitar arquivos de sessão, logs ou notas locais dentro de `.ai-context/local/`.
