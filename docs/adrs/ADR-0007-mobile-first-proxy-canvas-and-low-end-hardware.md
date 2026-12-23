# ADR-0007: Experiência Mobile-First, Proxy Canvas e Proteção para Hardware Modesto

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / Frontend / Produto / UX

## Contexto

Grande parte dos designers independentes, social media managers e estudantes acessa ferramentas web a partir de **celulares intermediários** ou **PCs/notebooks modestos** (sem GPU dedicada, 4–8 GB de RAM, conexões 4G/5G instáveis). Forçar inferência WebGPU pesada nesses aparelhos, carregar imagens 24–36 MP descomprimidas no canvas ou perder o progresso de um job quando a tela do celular bloqueia torna o produto inutilizável justamente para quem mais precisa de uma ferramenta gratuita e leve.

## Decisão

1. **Server-Side Default em Hardware Limitado:**
   - O modo `auto` seleciona `"server"` de forma **automática e silenciosa** sempre que detectar `!navigator.gpu`, `navigator.deviceMemory < 4`, dispositivo móvel/baixa capacidade gráfica ou qualquer erro/OOM/TDR em tentativa local (Fase 4).
   - Usuários em dispositivos compatíveis mantêm um seletor manual discreto para alternar entre processamento local e servidor quando desejarem.
2. **Proxy/Preview de Baixa Resolução no `CanvasEngine`:**
   - O `CanvasEngine` (TS puro fora do React) opera durante visualização, pan/zoom e pintura de máscara com uma cópia **proxy** redimensionada (`<= 1280px` no lado maior em mobile/baixa RAM; `<= 2048px` em desktop).
   - Uma imagem de 24 MP deixa de alocar ~96 MB de buffer RGBA no navegador para consumir apenas ~6 MB, mantendo 60 FPS e prevenindo encerramento súbito da aba (*OOM kill*).
3. **Coordenadas e Máscaras Normalizadas (`0.0..1.0`):**
   - Todas as caixas ROI e seleções enviadas à API trafegam normalizadas no espaço `[0.0, 1.0]`. O servidor projeta essas coordenadas e a máscara sobre a **imagem sanitizada em resolução original**, garantindo qualidade máxima no resultado mesmo tendo editado sobre proxy leve.
4. **Resiliência em Conexões Móveis:**
   - Upload via streaming seguro.
   - Reconexão automática de SSE utilizando `Last-Event-ID`.
   - Persistência temporária de `jobId` e metadados mínimos em `IndexedDB`/`sessionStorage` para recuperar automaticamente o andamento após troca de aba, recarga ou bloqueio de tela.
5. **Ergonomia Touch Nativa:**
   - `touch-action: none` na área do canvas; gestos nativos (*pinch-to-zoom* e pan com 2 dedos; pincel com 1 dedo).
   - **Offset visual / lupa (*loupe*)** acima do ponto de toque durante a pintura de máscara para que o dedo do usuário nunca tape a região sendo selecionada.
   - Alvos de toque >= `44×44px` e controles principais alcançáveis ao polegar.

## Alternativas Avaliadas

- **Manter imagem original 4K/8K no canvas em todos os dispositivos:** Causa travamento e fechamento de aba em iOS Safari e Android intermediários.
- **Limitar a qualidade final à resolução do proxy no mobile:** Inaceitável — penalizaria o usuário móvel com resultado inferior ao do desktop.
- **Exigir apenas desktop:** Exclui parcela expressiva do público-alvo e contradiz o manifesto de acessibilidade.

## Consequências

### Positivas
- Desempenho fluido (60 FPS) e baixo consumo de RAM em celulares e computadores antigos.
- Resultado final sempre entregue em resolução real (sem punir quem edita pelo celular).
- Experiência confiável mesmo em redes móveis intermitentes.

### Negativas
- Exige testes específicos de conversão `tela <-> proxy <-> normalizado (0..1)` e automação Playwright em viewport mobile com gestos touch.
- O servidor precisa gerar e armazenar o proxy adicional junto à imagem sanitizada (custo marginal mínimo e mesmo TTL de 30 min).

## Critérios de Revisão

Reavaliar os tetos do proxy (`1280px`/`2048px`) apenas mediante telemetria real de uso de memória e FPS em dispositivos móveis populares no Brasil.
