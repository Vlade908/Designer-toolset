# Armazenamento, Tratamento de Dados e Conformidade Legal — `gdet`

> Este documento define como cada dado é coletado, sanitizado, armazenado, retido e excluído no **Graphic Designer Essential Tools (`gdet`)**, bem como as salvaguardas jurídicas sob a **LGPD (Lei nº 13.709/2018)**, a **Lei de Direitos Autorais (Lei nº 9.610/98)** e o **DMCA §1202**.

---

## 1. Mapa Completo de Dados e Ciclo de Vida

| Categoria de Dado | Exemplos | Onde É Armazenado | Criptografia | Retenção / TTL | Finalidade Estrita |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Upload bruto** | Arquivo original enviado no `POST /upload` | Apenas buffer/stream efêmero no Rust Gateway (nunca gravado bruto no S3) | TLS 1.3 em trânsito | Segundos (descartado após re-encode) | Validação, sanitização e criação da cópia limpa |
| **Imagem sanitizada (Original limpa)** | PNG/WebP sem EXIF/GPS/IPTC/XMP | Storage Efêmero S3-compatível (bucket privado) | TLS 1.3 + SSE-S3/KMS em repouso | **TTL 30 min** (ou `DELETE` imediato) | Fonte imutável para inferência server-side e download |
| **Proxy de visualização** | WebP redimensionado (`<= 1280px` / `<= 2048px`) | Storage Efêmero S3 + memória local (`ImageBitmap`) | TLS 1.3 + SSE-S3/KMS | **TTL 30 min** (ou `DELETE` imediato) | Renderização leve a 60 FPS no `CanvasEngine` |
| **Máscaras e ROIs** | PNG alpha/binário da seleção + bbox normalizado | Storage Efêmero S3 (ou memória local no WebGPU) | TLS 1.3 + SSE-S3/KMS | **TTL 30 min** (ou `DELETE` imediato) | Recorte/matting e inpainting não destrutivo |
| **Resultados da IA** | Máscara alpha, imagem upscaled ou patch ROI | Storage Efêmero S3 | TLS 1.3 + SSE-S3/KMS | **TTL 30 min** (ou `DELETE` imediato) | Preview antes/depois e download pelo titular |
| **Metadados de Job** | `jobId`, `operation`, `status`, `owner_subject`, `queueLane`, `model`, `modelVersion`, `durationMs` | Redis (eventos SSE) + PostgreSQL (ledger/telemetria) | TLS 1.3 + criptografia em disco | Redis: 30 min; Ledger: conforme obrigação fiscal/auditoria (sem imagem) | Orquestração, reconexão SSE, cobrança justa e estorno |
| **Sessão / Identidade** | Token de sessão anônima assinado (free) ou conta autenticada (pro/studio) | Cookie `HttpOnly; Secure; SameSite=Lax` + PostgreSQL (apenas contas) | Hash/assinatura forte (Argon2id / Ed25519 / HMAC) | Sessão free: curta; Conta: até encerramento pelo titular | Controle de propriedade (anti-IDOR) e cotas |
| **IP de rede (Rate-limit)** | Hash com *salt* rotativo diário do IP | Redis (contadores efêmeros) | HMAC-SHA256 com salt diário | **24 horas** (rotação automática do salt) | Proteção anti-abuso e limitação de cota gratuita |
| **Logs Técnicos** | `request_id`, rota, status HTTP, latência, código de erro | Pipeline de observabilidade | TLS 1.3 + acesso restrito | 14–30 dias | Diagnóstico de falhas e disponibilidade |

### O que **NUNCA** É Armazenado em Logs ou Backups
- Bytes de imagem, previews, máscaras ou conteúdo base64.
- Metadados EXIF, coordenadas GPS, modelo de câmera ou informações pessoais contidas na imagem.
- URLs assinadas do storage efêmero (contêm tokens de acesso).
- Tokens de sessão, chaves de API, cabeçalhos `Authorization` ou `Cookie`.
- Endereço IP em texto claro após a camada de *edge* / hash diário.

---

## 2. Política de Retenção Mínima (*Ephemeral Storage*)

1. **Sanitização na Entrada:** Antes de gravar qualquer objeto no storage, o Rust Gateway re-codifica a imagem para PNG/WebP limpo, eliminando 100% de EXIF, GPS, IPTC, XMP, miniaturas embutidas e perfis potencialmente maliciosos.
2. **Expiração em Três Camadas:**
   - **Camada 1 — Lifecycle Policy no Bucket S3:** Expira automaticamente qualquer objeto após `TTL = 30 min` (configurável entre 15 e 30 min por ambiente).
   - **Camada 2 — Sweeper Ativo no Rust Gateway:** Remove proativamente objetos e metadados associados que passaram do `expiresAt`, cobrindo atrasos típicos de lifecycle de provedores S3.
   - **Camada 3 — Descarte Imediato pelo Usuário:** O botão **Descartar Agora** aciona `DELETE /api/v1/assets/{assetId}`, removendo original limpa, proxy, máscaras e resultados no servidor e limpando memória/`IndexedDB` no navegador.
3. **Sem Backups de Imagens:** O bucket efêmero é explicitamente excluído de versionamento, replicação longa e snapshots/backups.

---

## 3. Compromisso de Não Utilização para Treinamento

- **Zero Treinamento:** Imagens, máscaras e resultados de usuários **nunca** são utilizados para treinar, ajustar (*fine-tuning*), destilar ou avaliar modelos próprios ou de terceiros.
- **Processamento Isolado:** Os workers Python não têm acesso à internet (*egress zero*), o que impede tecnicamente qualquer exfiltração acidental para serviços externos de IA ou telemetria de modelos.
- **Licença e Transparência:** Todos os modelos rodam com pesos pré-treinados open-source auditados e versionados (`ADR-0004`).

---

## 4. Conformidade com a LGPD (Lei nº 13.709/2018)

| Requisito LGPD | Como o `gdet` Cumpre |
| :--- | :--- |
| **Finalidade e Adequação (art. 6º, I e II)** | Imagens são processadas exclusivamente para executar a operação solicitada pelo usuário (matting, upscale ou limpeza). |
| **Necessidade / Minimização (art. 6º, III)** | Remoção imediata de EXIF/GPS, anonimização de IP por hash diário e ausência de cadastro obrigatório no plano gratuito. |
| **Base Legal (art. 7º)** | **Execução de contrato / procedimentos preliminares** (art. 7º, V) para processar a imagem solicitada e **legítimo interesse com salvaguardas** (art. 7º, IX) para rate-limit e prevenção à fraude/abuso de cotas. |
| **Segurança (art. 6º, VII e art. 46)** | TLS 1.3, criptografia em repouso, isolamento de worker sem egress, anti-IDOR (`owner_subject`), sanitização em Rust e logs sem dados sensíveis. |
| **Eliminação (art. 18, VI)** | Botão de descarte imediato (`DELETE /api/v1/assets/{assetId}`) + TTL automático máximo de 30 minutos para todo conteúdo visual. |
| **Acesso e Transparência (art. 9º e 18, II)** | Aviso claro antes do upload informando o TTL de 30 min, a limpeza de EXIF/GPS e o não uso para treinamento; painel de cotas em `/api/v1/entitlements/me`. |
| **Transferência Internacional (art. 33)** | Caso a infraestrutura GPU/S3 opere fora do Brasil, o provedor deve possuir cláusulas contratuais padrão e criptografia adequada; o aviso de privacidade informa claramente a região de processamento. |
| **Dados de Terceiros e Menores** | Os Termos de Uso exigem que o usuário detenha base legal e autorização para enviar imagens contendo rostos/dados pessoais de terceiros. |

---

## 5. Política Jurídica e Termos Técnicos sobre Inpainting / Marca d'Água

### 5.1 Risco Legal Mapeado
- **Brasil — Lei de Direitos Autorais (Lei nº 9.610/98, art. 107):** A supressão ou alteração não autorizada de informações técnicas sobre gestão de direitos autorais (incluindo marcas d'água digitais/visuais de terceiros) constitui ilícito sujeito a responsabilização civil e penal.
- **EUA / Internacional — DMCA §1202:** Proíbe a remoção ou alteração intencional de *Copyright Management Information (CMI)*.
- **Risco Operacional:** Serviços anunciados como "removedores de marca d'água" sofrem bloqueios recorrentes de provedores de nuvem, registradores de domínio e **gateways de pagamento** (inviabilizando o SaaS Freemium).

### 5.2 Enquadramento e Controles Técnicos Obrigatórios
1. **Posicionamento Oficial:** Em toda a UI, metadados SEO, documentação e marketing, a ferramenta é denominada exclusivamente **"Remoção de Objetos / Limpeza (Inpainting)"** — destinada a restaurar fotos, remover objetos indesejados, poeira/imperfeições ou limpar marcas **próprias** em arquivos originais do usuário.
2. **Aceite Explícito (`ownershipAttestation: true`):** O endpoint `POST /api/v1/jobs` rejeita requisições de `inpaint` sem declaração afirmativa de titularidade/autorização (`422 Unprocessable Entity`). A UI exibe uma caixa concisa e clara no primeiro uso (e registra apenas o booleano + timestamp/versão do termo no job, nunca o conteúdo da imagem).
3. **Controles Anti-Abuso:** Rate-limit mais restrito para uso anônimo em `inpaint`, proibição de automação em lote anônima nessa rota e cláusula expressa nos Termos de Uso responsabilizando o usuário por violações de direitos autorais de terceiros.
4. **Canal de Notificação e Takedown:** Embora o storage seja efêmero (30 min), o produto deve manter um canal público de contato legal/DPO para requisições de direitos autorais e dúvidas de privacidade.
5. **Isenção Técnica:** O modelo `LaMa` realiza síntese estatística de textura ao redor da máscara; não há garantia de fidelidade documental nem de recuperação de informação oculta sob áreas mascaradas. O uso da ferramenta para adulteração fraudulenta de comprovantes, documentos oficiais ou obras protegidas é estritamente proibido.

---

## 6. Direitos Autorais e Conteúdo de Terceiros
- O usuário mantém **100% dos direitos** sobre as imagens enviadas e sobre os resultados processados, na extensão permitida pela lei aplicável.
- O `gdet` não reivindica licença de distribuição, exibição pública ou uso comercial sobre o conteúdo dos usuários — apenas permissão técnica transitória e limitada para processar e devolver o arquivo dentro do TTL de 30 minutos.
