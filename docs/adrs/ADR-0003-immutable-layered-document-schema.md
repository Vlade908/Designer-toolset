# ADR-0003: Schema Imutável de Documento em Camadas (`schemaVersion: "1.0"`)

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / Frontend / Produto

## Contexto

O MVP entrega três utilitários diretos (remoção de fundo, upscale e remoção de objetos/limpeza). Porém, a visão estratégica de produto é evoluir o **Graphic Designer Essential Tools (`gdet`)** para um **editor de composição em camadas estilo Photoshop online** na Fase 5. Modelar o estado do MVP como uma única imagem "antes/depois" mutável forçaria uma reescrita completa do frontend, do canvas e dos contratos de saída da IA.

## Decisão

Adotar desde o Dia 1 um **schema imutável de documento baseado em camadas** (`schemaVersion: "1.0"`):

- `Document`: `{ schemaVersion, id, canvas: { width, height, colorSpace, dpi }, activeLayerId, layers: Layer[], assets: Record<AssetId, AssetRef>, historyCursor }`
- `Layer`: `{ id, type: "raster" | "mask" | "patch" | "text" | "adjustment", name, visible, locked, opacity, blendMode, transform: { a, b, c, d, tx, ty }, offset: { x, y }, boundingBox: { width, height }, assetId, maskLayerId?, provenance?: { jobId, model, modelVersion, executionMode } }`
- `AssetRef`: `{ id, mimeType, width, height, sha256, storage: "ephemeral_remote" | "local_opfs" | "memory", expiresAt? }`

Regras derivadas:
1. **Nenhuma operação de IA sobrescreve a imagem original.**
2. **`remove_bg`** cria um asset de máscara (`type: "mask"`) vinculado via `maskLayerId` (modo não destrutivo), podendo exportar RGBA achatado apenas no download.
3. **`inpaint`** executa sobre ROI + padding e retorna um asset parcial (`type: "patch"`) posicionado por `offset {x, y}` e `boundingBox {width, height}`, preservando 100% da nitidez fora da máscara.
4. **`upscale`** gera um novo asset/camada (ou revisão de documento) com dimensões explícitas e `provenance` auditável.
5. Campos futuros (`text`, `adjustment`, `blendMode`, matriz afim `transform`) já existem tipados no contrato.

## Alternativas Avaliadas

- **Estado simples `{ originalUrl, resultUrl }`:** Rápido para uma única operação, mas inviabiliza desfazer seletivo, múltiplos recortes/limpezas encadeados e composição multicamada na Fase 5.

## Consequências

### Positivas
- Edição não destrutiva e histórico confiável já no MVP.
- Economia de banda e memória no inpainting (patch parcial em vez de reenviar a imagem inteira).
- Evolução natural para texto, ajustes, blend modes e projeto `.gdet` sem quebrar contratos da IA.

### Negativas
- Pequeno custo adicional de modelagem inicial no `CanvasEngine` e nos payloads de resultado do worker.

## Critérios de Revisão

Incrementar para `schemaVersion: "2.0"` somente se forem introduzidos recursos incompatíveis (ex.: espaços de cor CMYK/ICC completos ou *smart objects* aninhados), mantendo migrador `1.0 -> 2.0`.
