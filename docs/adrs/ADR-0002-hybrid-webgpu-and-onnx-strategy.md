# ADR-0002: Estratégia Híbrida WebGPU e Matriz de Runtime ONNX (Browser vs. Rust vs. Python)

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / ML Ops / Produto

## Contexto

Inferência em GPU na nuvem gera custo variável elevado (~US\$ 0,40–1,10/hora por GPU). Em um produto **SaaS Freemium** com missão acessível, depender 100% de GPU server-side ameaça a sustentabilidade financeira em picos de tráfego gratuito. Por outro lado, rodar modelos pesados diretamente no navegador via WebGPU ainda esbarra em limitações severas: *cold start* de download (100–300 MB), limite agressivo de memória no Safari/iOS (~300–500 MB) e **GPU TDR (~2s)** no Windows que reseta a placa em kernels longos.

## Decisão

1. **Contrato Híbrido desde o Dia 1:** Todo pedido de processamento em `POST /api/v1/jobs` e camada gerada (`provenance.executionMode`) suporta `"server" | "local_webgpu" | "auto"`.
2. **MVP (Fases 1–3) Server-Side First:** As três ferramentas iniciais executam no **Python Worker server-side** como padrão para garantir qualidade estável, acessibilidade em qualquer celular/PC modesto e entrega mais rápida do MVP.
3. **Fase 4 — WebGPU Local-First Progressivo:** Ativar `onnxruntime-web` com cache persistente em **OPFS** apenas em desktops compatíveis (heurística leve), começando por `BiRefNet-lite` quantizado (MIT) e experimentos opt-in com `LaMa` em ROI pequeno. Qualquer falha, ausência de `navigator.gpu` ou baixa RAM aciona fallback silencioso para `"server"`.
4. **Papel do Rust `ort`:** Utilizar ONNX Runtime em Rust (`ort`) apenas quando houver ganho medido em pós-processamento determinístico, blending/composição ou modelos ONNX leves e congelados de baixa latência — mantendo inferência GPU pesada (`Real-ESRGAN`, `SwinIR`, `BiRefNet` full-res, `LaMa` FP16) no Python Worker.

## Alternativas Avaliadas

- **WebGPU obrigatório já na Fase 1:** Zeraria custo inicial de GPU, mas quebraria experiência em celulares, PCs antigos, navegadores sem WebGPU e geraria abandono alto por download inicial lento.
- **100% Server-Side sem plano híbrido:** Mais simples hoje, porém inviabiliza escala sustentável de usuários gratuitos sem encarecer planos pagos ou impor limites muito restritivos.

## Consequências

### Positivas
- MVP confiável em qualquer dispositivo desde o lançamento.
- Caminho claro na Fase 4 para cortar custo marginal do tier `free` em desktops modernos sem alterar contratos da API.
- Separação objetiva entre o que pertence a Browser, Rust `ort` e Python.

### Negativas
- Exige manter abstração `executionMode` e verificação de integridade de modelos também no cliente a partir da Fase 4.
- Usuários de `Real-ESRGAN 4x` em alta resolução continuarão dependendo de GPU server-side.

## Critérios de Revisão

Reavaliar limites de WebGPU quando Safari/iOS e drivers mobile estabilizarem suporte amplo a quantização FP16/INT4 e WebGPU sem crashes de aba acima de 512 MB.
