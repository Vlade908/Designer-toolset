# ADR-0004: Seleção de Modelos Open-Source e Conformidade de Licenças

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** ML Ops / Jurídico / Produto

## Contexto

O `gdet` não treina modelos do zero e operará como **SaaS Freemium** (com planos pagos `pro` e futuro `studio`). Vários modelos populares de visão computacional possuem licenças **não comerciais** (CC-BY-NC), o que cria grave passivo jurídico e impede monetização legítima. Além disso, o uso de *inpainting* exige atenção à transparência técnica e verificação de integridade dos pesos em ambiente sem internet.

## Decisão

1. **Catálogo Oficial Aprovado (Licenças Permissivas):**

| Ferramenta | Modelo Oficial | Licença | Uso no `gdet` |
| :--- | :--- | :--- | :--- |
| **Remoção de Fundo** | `BiRefNet` (full-res no servidor; `BiRefNet-lite` na Fase 4 WebGPU) | **MIT** | Padrão obrigatório para `remove_bg` |
| **Upscale** | `Real-ESRGAN` (`RealESRGAN_x4plus`) | **BSD-3-Clause** | Padrão obrigatório para `upscale` (tiled `512px`, overlap `32px`) |
| **Upscale (Opcional)** | `SwinIR` | **Apache-2.0** | Alternativa opcional para preservação fina de texturas/bordas |
| **Remoção de Objetos / Limpeza** | `LaMa` (`big-lama`) | **Apache-2.0** | Padrão obrigatório para `inpaint` (ROI crop-and-composite, `padding=128px`) |

2. **Proibição Explícita:** **`BRIA RMBG 1.4` e `BRIA RMBG 2.0` são proibidos** neste repositório por usarem licença **CC-BY-NC 4.0** (uso comercial vedado sem contrato pago).
3. **Integridade e Supply Chain:** Todos os arquivos de pesos residem fora do Git, são provisionados em imagem/volume interno (zero download em runtime) e têm hash **SHA-256** verificado antes do worker aceitar jobs. Preferir formatos seguros (`safetensors` / ONNX) sempre que disponíveis.
4. **Enquadramento da Feature de Inpainting:** Denominada em toda a UI, marketing e documentação como **"Remoção de Objetos / Limpeza (Inpainting)"**, com aceite explícito de titularidade/autorização (`ownershipAttestation: true`) para blindagem contra LDA (Lei nº 9.610/98, art. 107), DMCA §1202 e políticas de gateways de pagamento.

## Alternativas Avaliadas

- **`BRIA RMBG 1.4/2.0`:** Qualidade competitiva, mas bloqueado pelo licenciamento não comercial incompatível com SaaS Freemium.
- **`HAT` (Upscale):** Qualidade muito alta em cenários específicos, porém maior custo computacional/VRAM no MVP; pode ser avaliado futuramente caso licença e benchmark justifiquem.
- **APIs proprietárias pagas (SaaS de terceiros):** Violaria o princípio de zero vendor lock-in e comprimira margens da camada gratuita.

## Consequências

### Positivas
- Segurança jurídica total para monetização freemium/pro/studio sem royalties de modelo.
- Independência total de APIs externas e previsibilidade de custo por GPU.
- Rastreabilidade criptográfica (SHA-256) e de proveniência (`model`, `modelVersion`).

### Negativas
- Equipe assume responsabilidade por benchmark, *tiling*, exportação ONNX e atualização de versões dos modelos.

## Critérios de Revisão

Qualquer inclusão ou troca de modelo exige: revisão da licença tanto do código quanto dos pesos, benchmark na suite `gpu-regression` (SSIM/PSNR/MAE/VRAM) e novo ADR.
