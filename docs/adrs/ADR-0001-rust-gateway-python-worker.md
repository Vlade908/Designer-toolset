# ADR-0001: Gateway Principal em Rust e Worker de Inferência Isolado em Python

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / Engenharia / AppSec

## Contexto

O **Graphic Designer Essential Tools (`gdet`)** recebe uploads arbitrários de imagens da internet e executa modelos pesados de visão computacional (`BiRefNet`, `Real-ESRGAN`, `SwinIR`, `LaMa`). Bibliotecas de imagem em C/C++ frequentemente usadas em ecossistemas Python (`OpenCV`, `Pillow`, `ImageMagick`) têm histórico recorrente de vulnerabilidades de memória e *decompression bombs*. Ao mesmo tempo, o ecossistema maduro de inferência GPU/FP16 e pré-processamento de visão continua centrado em Python/PyTorch/ONNX Runtime.

## Decisão

Separar estritamente o backend em dois serviços:

1. **`services/gateway` (Rust — Axum + Tokio + Tower):** Único serviço exposto publicamente. Responsável por autenticação/sessão, rate limit, *entitlements* e ledger atômico de cotas, streaming de upload, validação estrita de *magic bytes* e teto de pixels (`checked_mul`), decodificação *memory-safe* e *re-encoding* sanitizador (remove 100% EXIF/GPS/IPTC/XMP), gravação no storage efêmero, publicação na fila e streaming SSE.
2. **`services/inference-worker` (Python — isolado):** Sem porta HTTP pública, usuário não-root, *rootfs* somente leitura, **egress de rede ZERO**. Consome exclusivamente jobs da fila e lê apenas imagens **já sanitizadas** pelo Rust Gateway. Pesos de modelos são pré-provisionados e verificados por SHA-256 no startup.

## Alternativas Avaliadas

- **Backend único em Python (FastAPI):** Menor número de serviços, porém aumenta o risco de segurança em parsers de imagem expostos diretamente à internet, eleva consumo de RAM em I/O/streaming concorrente e fragiliza a confiabilidade de cotas/SSE sob picos de tráfego.
- **Backend 100% em Rust (incluindo inferência via `ort`/`candle`):** Excelente footprint e segurança, mas retarda suporte a modelos SOTA recentes (`BiRefNet`, `LaMa`, `SwinIR`), encarece otimização CUDA/TensorRT e exige manutenção pesada de exportação de operadores customizados.

## Consequências

### Positivas
- Redução drástica da superfície de ataque: o Python nunca toca uploads brutos.
- Concorrência eficiente e baixo custo de memória/CPU na borda (gateway, SSE e streaming).
- Escala independente: é possível escalar gateways baratos (CPU) separado de workers caros (GPU *scale-to-zero*).

### Negativas
- Operação poliglota (Rust + Python) exige duas toolchains no CI e Docker Compose.
- Exige contratos rígidos e versionados entre gateway e worker (fila + Pydantic/serde).

## Critérios de Revisão

Reavaliar se um único modelo consolidado com suporte maduro a `ort`/CUDA em Rust permitir substituir parte relevante da frota GPU com ganho medido de custo e sem perda de qualidade perceptual.
