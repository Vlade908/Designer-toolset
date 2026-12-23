# Manifesto do Produto e da Engenharia — Graphic Designer Essential Tools (`gdet`)

## 1. Nossa Intenção

Ferramentas básicas de tratamento e preparação de imagem — aumentar resolução, recortar fundos complexos e limpar objetos indesejados — viraram reféns de assinaturas caras, pacotes pesados e fluxos cheios de anúncios ou marcas d'água impostas sobre o próprio resultado.

O **Graphic Designer Essential Tools (`gdet`)** existe para entregar uma suíte web **profissional, extremamente leve, rápida e financeiramente sustentável** no modelo **SaaS Freemium**: uma camada gratuita genuinamente útil para o dia a dia de designers, estudantes e criadores, sustentada por planos pagos (`pro` e futuro `studio`) que ampliam cotas, prioridade na fila, resolução máxima e recursos avançados de produtividade.

Nosso objetivo de longo prazo é evoluir dessa suíte de utilitários de IA para um **editor de composição em camadas no navegador** — sem sacrificar leveza, privacidade nem acessibilidade em celulares e computadores modestos.

---

## 2. Princípios Inegociáveis

1. **Gratuidade Honesta e Sustentável:** O plano `free` entrega qualidade real de modelo (sem degradar propositalmente o recorte ou estampar marca d'água no resultado). A sustentabilidade vem de limites justos de cota diária, resolução e prioridade de fila parametrizáveis — e de otimização agressiva de custo (tiling, ROI crop e execução híbrida WebGPU na Fase 4).
2. **Leveza como Funcionalidade:** Cada megabyte de JavaScript e cada milissegundo de bloqueio na thread principal é tratado como defeito. O usuário não precisa baixar um aplicativo de gigabytes para recortar um cabelo ou restaurar uma foto.
3. **Inclusão de Hardware (Mobile & PCs Modestos First-Class):** O produto não assume que todo designer tem um MacBook M-series ou placa RTX. Dispositivos móveis e PCs modestos usam proxy leve no canvas e processamento server-side confiável por padrão, com suporte nativo a toque e resiliência de rede.
4. **Privacidade por Padrão (Efêmero de Verdade):** As imagens enviadas pertencem exclusivamente ao usuário. Metadados sensíveis (EXIF/GPS) são eliminados antes de chegar à IA, os arquivos expiram automaticamente (TTL padrão de **30 minutos**), podem ser descartados na hora e **nunca** são usados para treinar modelos.
5. **Edição Não Destrutiva desde o Dia 1:** A imagem original nunca é sobrescrita. Máscaras, patches de inpainting e upscales nascem como camadas imutáveis (`layers[]`), preparando o terreno para composição profissional estilo Photoshop sem reescrita.
6. **Zero Vendor Lock-in:** Modelos exclusivamente open-source pré-treinados com licença comercialmente segura (`BiRefNet`, `Real-ESRGAN`, `SwinIR`, `LaMa`). Storage S3-compatível, fila desacoplada e containers padrão permitem rodar localmente ou migrar de provedor de nuvem sem aprisionamento.
7. **Conformidade Legal e Ética Explícita:** A ferramenta de inpainting é concebida e comunicada como **Remoção de Objetos / Limpeza (Inpainting)** — para limpar imperfeições, objetos intrusos ou marcas próprias — exigindo confirmação explícita de titularidade/autorização do usuário.

---

## 3. Escopo do MVP e Visão de Evolução

### Ferramentas do MVP
1. **Remoção de Fundo (Background Removal / Matting):** Recorte preciso de bordas finas (cabelos, pelos, vidros e transparências) usando `BiRefNet` (MIT), produzindo uma **máscara alpha não destrutiva** acoplada à imagem original.
2. **Upscale de Imagens (Super Resolution):** Ampliação `2x` e `4x` usando `Real-ESRGAN` (BSD-3-Clause) com opção `SwinIR` (Apache-2.0), executada com *tiling* (`512px`, overlap `32px`) e *feathering* para evitar emendas visíveis e estouro de memória.
3. **Remoção de Objetos / Limpeza (Inpainting):** Usuário pinta uma máscara sobre o objeto indesejado (ou usa o cursor com lupa no celular) e o modelo `LaMa` (Apache-2.0) reconstrói apenas a área recortada (*ROI crop-and-composite*) devolvendo uma camada `patch` com `offset` e `boundingBox` exatos.

### Evolução Prevista
- **Fase 4:** Execução progressiva **WebGPU Local-First** em navegadores/desktops compatíveis (reduzindo custo de servidor) + billing real dos planos SaaS (`free`, `pro`, `studio`).
- **Fase 5:** Composição multicamada completa (texto, formas, múltiplas máscaras, `blendMode`, ajustes de cor e histórico avançado) reaproveitando o mesmo schema `Document` (`schemaVersion: "1.0"`).

---

## 4. Fluxo Ponta a Ponta da Experiência do Usuário

```text
[Upload] -> [Sanitização & Proxy] -> [Configuração da Operação] -> [Fila com Progresso]
   -> [Preview & Comparação Antes/Depois] -> [Download] -> [Descarte / Expiração 30 min]
```

### Comportamento Exato de Cada Módulo

| Módulo | Comportamento Esperado | Estados Obrigatórios de UI |
| :--- | :--- | :--- |
| **1. Upload** | Aceita drag-and-drop, seletor de arquivo e colar da área de transferência (`PNG`, `JPEG`, `WebP`). Envia via streaming ao gateway Rust, que valida *magic bytes*, teto de MP/MB do tier e remove EXIF/GPS. | Vazio, arrastando arquivo, enviando (% real), erro claro de formato/limite (`413`/`415`/`422`). |
| **2. Preview & Proxy** | O `CanvasEngine` recebe o proxy leve (`<= 1280px` no mobile/baixa RAM; `<= 2048px` no desktop). Pan/zoom fluem fora do React a 60 FPS; no mobile, pinch-to-zoom, pan com 2 dedos e pincel com 1 dedo + lupa (*loupe*). | Carregando proxy, pronto para edição, indicador discreto de resolução original vs. preview. |
| **3. Operação & Fila** | Usuário escolhe `remove_bg`, `upscale` (2x/4x, modelo) ou `inpaint` (pinta máscara + confirma `ownershipAttestation`). Gateway reserva cota atomicamente no ledger e despacha para `jobs:priority` ou `jobs:standard`. | Aguardando na fila (posição/lane), processando (barra/etapa via SSE), reconectando (se tela bloquear), cota esgotada (`402`/`429`). |
| **4. Resultado & Comparação** | Ao concluir (`job.completed`), o resultado entra como **nova camada imutável**. Usuário alterna visibilidade ou arrasta divisor **antes/depois** (split slider / side-by-side) sobre fundo xadrez (alpha), preto ou branco. | Sucesso, comparação ativa, toggle de camada, aviso claro se houve estorno automático em caso de falha (`refunded`). |
| **5. Download** | Download em resolução original (PNG com alpha, WebP ou JPEG configurável). A URL de entrega é privada, de curta duração e sem cache público. | Gerando download, concluído, link expirado (oferece nova assinatura se ainda dentro dos 30 min). |
| **6. Descarte** | Botão explícito **Descartar Agora** dispara `DELETE /api/v1/assets/{assetId}`, removendo imediatamente original, proxy e resultados no servidor e limpando o `IndexedDB`/memória local. Sem ação do usuário, o TTL de 30 min remove tudo automaticamente. | Confirmação rápida, descartando, descartado com aviso de limpeza total. |

---

## 5. Diretriz Estética e de Interface

- Inspiração funcional em ferramentas de precisão (**Linear**, **Vercel**, **Apple Health**): máxima área útil para a imagem, controles objetivos, alto contraste (WCAG AA mínimo).
- Tema escuro neutro (melhor avaliação de cor e transparência) e tema claro técnico alternáveis pelo usuário.
- **Proibido:** gradientes azul-roxo genéricos, sombras exageradas, pop-ups intrusivos, banners de upsell agressivos ou ícones decorativos sem função.
- **Zero strings hardcoded:** toda interface, tooltip e mensagem legal nasce pronta para internacionalização via catálogo tipado.
