---
name: gdet-cv-inference
description: "Use when selecting open-source vision models, checking model licenses, configuring tiling or ROI crop-and-composite, optimizing VRAM/FP16/ONNX, or enabling WebGPU execution in GDET."
metadata:
  category: discipline
  triggers: model-selection, birefnet, real-esrgan, swinir, lama, tiling, roi-crop, vram, onnx, webgpu, license
---

# GDET CV & Inference MLOps

Skill de visão computacional e engenharia de inferência otimizada para **Graphic Designer Essential Tools (`gdet`)**.

## O que esta skill decide

1. **Catálogo de modelos e licenças:** Aprovação ou rejeição de modelos open-source pré-treinados conforme compatibilidade comercial com SaaS Freemium (zero treinamento do zero).
2. **Estratégia de runtime:** Escolha entre Python Worker (PyTorch/ONNX-GPU/TensorRT), Rust `ort` (pós-processamento e modelos ONNX leves/estáveis) e Browser WebGPU (`onnxruntime-web` + OPFS na Fase 4).
3. **Particionamento de memória:** Parâmetros de *tiling* para upscale (`tile_size=512`, `tile_overlap=32`, feathering) e *ROI crop-and-composite* para inpainting (`padding=128px`).
4. **Orçamento de VRAM e latência:** Quantização (FP16/INT8), `torch.inference_mode()`, liberação explícita de tensores e tratamento de `CUDA OOM` sem derrubar o worker.
5. **Heurística de fallback local → servidor:** Limiares de detecção de hardware (`!navigator.gpu`, `deviceMemory < 4`, TDR/OOM) para proteger usuários de celulares e PCs modestos.

## Critérios de qualidade obrigatórios

- Apenas pesos com licença permissiva validada: `BiRefNet` (MIT), `Real-ESRGAN` (BSD-3-Clause), `SwinIR` (Apache-2.0) e `LaMa` (Apache-2.0).
- Hash SHA-256 obrigatório de cada arquivo de peso, verificado no startup do worker antes de consumir a fila.
- Nenhum download de pesos em tempo de execução (compatível com isolamento de rede zero).
- Uso de `tiling` com overlap/blending determinístico no upscale para evitar *seams* e picos imprevisíveis de VRAM.
- Inpainting deve operar exclusivamente sobre o recorte ROI + padding e retornar um `patch` layer com `offset` e `boundingBox` exatos, preservando 100% da nitidez fora da máscara.
- Benchmarks registrados (p50, p95, pico de VRAM/RAM, PSNR/SSIM ou IoU alpha) antes de promover novo modelo ou quantização.

## Checklist de revisão

- [ ] A licença do código **e** dos pesos permite uso comercial em SaaS Freemium?
- [ ] Existe teste de contrato validando shapes, canais (RGB/RGBA), faixa `[0, 1]` e preservação de dimensões?
- [ ] Em caso de `CUDA OOM`, o worker libera memória e publica `job.failed` com código recuperável para estorno automático da cota?
- [ ] Nenhuma imagem de usuário é retida em cache global de modelo, disco persistente ou pipeline de avaliação?
- [ ] Para WebGPU (Fase 4), o kernel respeita limites de execução para não acionar GPU TDR (~2s no Windows) nem estouro de aba no Safari/iOS?

## Anti-padrões bloqueantes

- Adotar `BRIA RMBG 1.4/2.0` (CC-BY-NC 4.0) ou modelos com pesos não-comerciais/pesquisa apenas.
- Rodar `Real-ESRGAN 4x` ou `SwinIR` em imagem inteira 4K sem *tiling*.
- Redimensionar a imagem inteira para 512px no inpainting (destrói a nitidez do fundo fora da máscara).
- Baixar modelos do Hugging Face dinamicamente durante o processamento de um job.
