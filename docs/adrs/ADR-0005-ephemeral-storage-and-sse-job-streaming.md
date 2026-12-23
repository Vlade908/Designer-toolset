# ADR-0005: Armazenamento Efêmero (TTL 30 min) e Streaming de Jobs via SSE

- **Status:** Aceito
- **Data:** 2026-12-23
- **Decisores:** Arquitetura / AppSec / LGPD

## Contexto

O processamento de imagem é assíncrono (pode levar de poucos segundos até dezenas de segundos em upscales grandes). O usuário precisa de feedback em tempo real (inclusive reconexão confiável quando bloqueia a tela do celular) sem sobrecarregar o servidor com polling agressivo. Simultaneamente, o compromisso de privacidade por padrão e conformidade com a LGPD exige que nenhuma imagem permaneça armazenada além do necessário.

## Decisão

1. **Storage Efêmero S3-Compatível (MinIO local / R2 ou S3 prod):**
   - Armazena apenas imagens **já sanitizadas** pelo Rust Gateway, proxies, máscaras e resultados.
   - **TTL padrão de 30 minutos** (configurável entre 15 e 30 minutos por ambiente) garantido por três camadas: *lifecycle policy* no bucket, *sweeper* ativo no gateway e exclusão imediata sob demanda (`DELETE /api/v1/assets/{assetId}`).
   - Entrega via `GET /api/v1/assets/{assetId}` validando `owner_subject`, com URL assinada de curta duração (`<= 5 min`), `Cache-Control: private, no-store` e `X-Content-Type-Options: nosniff`.
   - Zero backups, zero versionamento e zero replicação longa para o bucket efêmero.
2. **Progresso de Jobs via Server-Sent Events (SSE):**
   - Endpoint `GET /api/v1/jobs/{jobId}/events` unidirecional (servidor → cliente), sobre HTTPS padrão.
   - Suporte nativo a **`Last-Event-ID`**: o Redis mantém buffer circular curto (até 50 eventos ou 30 min) por `jobId`, permitindo reconexão sem perda de eventos em redes móveis instáveis.
   - Complementado por `GET /api/v1/jobs/{jobId}` para hidratação completa após recarga ou encerramento da aba.

## Alternativas Avaliadas

- **WebSockets bidirecionais:** Complexidade desnecessária de *handshake*, escalabilidade e reconexão, já que o cliente envia comandos por HTTP REST (`POST /jobs`, `DELETE /assets`) e só precisa *receber* atualizações de status.
- **Polling HTTP curto (`GET /jobs/{id}` a cada 1s):** Gera tráfego e carga desnecessários em picos de tráfego gratuito e adiciona latência percebida.
- **Persistência de imagens por dias/semanas:** Aumenta custo de storage, superfície de vazamento e atrito com a LGPD; persistência de projetos ficará restrita a um modo **opt-in** na Fase 5.

## Consequências

### Positivas
- Compatibilidade nativa com proxies/CDNs e reconexão resiliente em dispositivos móveis.
- Risco minimizado de vazamento de dados pessoais e conformidade direta com LGPD (art. 6º, III e art. 18, VI).
- Zero vendor lock-in graças ao protocolo S3 padrão.

### Negativas
- Se o usuário fechar o navegador e retornar após 30 minutos, precisará reenviar a imagem original (mitigado por aviso claro antes do upload e download imediato ao concluir).

## Critérios de Revisão

Reavaliar TTL e persistência exclusivamente para um módulo futuro **opt-in** de projetos em nuvem (`studio`/Fase 5), sem alterar a política efêmera padrão das ferramentas avulsas.
