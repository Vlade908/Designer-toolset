---
name: gdet-appsec-lgpd
description: "Use when reviewing file uploads, image sanitization, STRIDE threats, worker sandboxing, IDOR/quota abuse prevention, LGPD privacy rules, or legal terms for inpainting in GDET."
metadata:
  category: discipline
  triggers: security, threat-model, stride, lgpd, exif, image-bomb, polyglot, idor, ssrf, dmca, lda, watermark, audit
---

# GDET AppSec, DevSecOps & LGPD

Skill de segurança de aplicação, privacidade e conformidade legal para **Graphic Designer Essential Tools (`gdet`)**.

## O que esta skill decide

1. **Threat modeling (STRIDE):** Vetores específicos de processamento de imagens, APIs públicas, filas, storage efêmero, URLs assinadas e abuso de cotas freemium.
2. **Defesa em profundidade no upload:** Regras de validação de *magic bytes*, limites de bytes/dimensão/megapixels, decodificação *memory-safe* em Rust e *re-encoding* sanitizador.
3. **Isolamento do worker Python:** Políticas de container (não-root, *rootfs* read-only, `cap_drop: ALL`, egress de rede zero, tmpfs limitado).
4. **Conformidade LGPD e retenção efêmera:** Minimização de dados, TTL padrão de 30 minutos, descarte imediato via `DELETE`, remoção de EXIF/GPS/IPTC/XMP e proibição absoluta de treinamento com imagens do usuário.
5. **Blindagem jurídica de Inpainting:** Enquadramento como **"Remoção de Objetos / Limpeza (Inpainting)"**, aceite obrigatório de titularidade/autorização (`ownershipAttestation: true`) e controles contra abuso em lote (LDA Lei nº 9.610/98 art. 107 e DMCA §1202).

## Critérios de qualidade obrigatórios

- Nunca confiar em extensão de arquivo ou header `Content-Type` enviado pelo cliente.
- Verificar cabeçalho e teto de pixels (`checked_mul`) **antes** de alocar qualquer buffer de imagem.
- Re-codificar todo upload para PNG/WebP limpo no Rust Gateway antes de qualquer gravação acessível ao worker Python.
- Validar `owner_subject` em todas as rotas de leitura, stream SSE e deleção (zero IDOR).
- URLs assinadas de curta duração (`<= 5 min`), cabeçalhos `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff` e CSP restritiva.
- Bloquear merge no CI se `cargo audit`, `cargo deny`, `pip-audit` ou `npm audit` reportarem vulnerabilidades altas/críticas ou licenças proibidas.

## Checklist de revisão

- [ ] Existe algum caminho onde o Python lê bytes brutos do cliente? (Deve ser **NÃO**.)
- [ ] Logs estruturados omitem imagens, base64, máscaras, URLs assinadas, tokens e IPs brutos?
- [ ] A rota `POST /api/v1/jobs` exige `Idempotency-Key` e verifica limite de cota atomicamente antes de enfileirar?
- [ ] A operação `inpaint` rejeita chamadas sem `ownershipAttestation: true`?
- [ ] Segredos e credenciais vêm exclusivamente de variáveis de ambiente/secret manager (nunca versionados)?

## Anti-padrões bloqueantes

- Usar `ImageMagick`, `ffmpeg` ou `Pillow` diretamente sobre uploads não sanitizados da internet.
- Permitir que o usuário forneça URLs externas para o servidor baixar imagem (superfície SSRF).
- Persistir arquivos no bucket sem política de TTL (lifecycle) nem rota de exclusão imediata.
- Rotular ou divulgar o produto como "removedor de marca d'água de bancos de imagem".
