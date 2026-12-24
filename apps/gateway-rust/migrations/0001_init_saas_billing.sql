-- Fase 4.1: Persistência durável de planos, identidade/sessões, ledger atômico e billing SaaS.
-- Privacidade (LGPD / DATA_AND_PRIVACY.md): bytes de imagem, máscaras, EXIF e URLs assinadas
-- NUNCA são persistidos neste banco — apenas metadados operacionais e registros contábeis.

CREATE TABLE IF NOT EXISTS plans (
    tier TEXT PRIMARY KEY,
    quota_period TEXT NOT NULL CHECK (quota_period IN ('daily', 'monthly')),
    quota_limit BIGINT NOT NULL CHECK (quota_limit >= 0),
    max_upload_bytes BIGINT NOT NULL CHECK (max_upload_bytes > 0),
    max_input_megapixels INTEGER NOT NULL CHECK (max_input_megapixels > 0),
    max_upscale_output_megapixels INTEGER NOT NULL CHECK (max_upscale_output_megapixels > 0),
    max_inpaint_mask_coverage_percent SMALLINT NOT NULL CHECK (
        max_inpaint_mask_coverage_percent > 0 AND max_inpaint_mask_coverage_percent <= 100
    ),
    allowed_upscale_factors JSONB NOT NULL,
    max_concurrent_jobs BIGINT NOT NULL CHECK (max_concurrent_jobs > 0),
    queue_lane TEXT NOT NULL CHECK (queue_lane IN ('priority', 'standard')),
    features JSONB NOT NULL DEFAULT '{}'::jsonb,
    monthly_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_price_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'USD',
    provider_price_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    subject TEXT NOT NULL UNIQUE,
    email TEXT UNIQUE,
    display_name TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY,
    subject TEXT NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    token_hash TEXT NOT NULL UNIQUE,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('anonymous_session', 'authenticated_account')),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_subject ON user_sessions (subject);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON user_sessions (expires_at);

CREATE TABLE IF NOT EXISTS quota_periods (
    subject TEXT NOT NULL,
    period_key TEXT NOT NULL,
    committed_count BIGINT NOT NULL DEFAULT 0 CHECK (committed_count >= 0),
    reserved_count BIGINT NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (subject, period_key)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
    id UUID PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE,
    subject TEXT NOT NULL,
    tier TEXT NOT NULL REFERENCES plans(tier),
    period_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('remove_bg', 'upscale', 'inpaint')),
    queue_lane TEXT NOT NULL CHECK (queue_lane IN ('priority', 'standard')),
    state TEXT NOT NULL CHECK (state IN ('reserved', 'committed', 'refunded')),
    refund_reason TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (subject, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_ledger_subject_created
    ON ledger_entries (subject, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_reserved_expires
    ON ledger_entries (expires_at)
    WHERE state = 'reserved';

CREATE TABLE IF NOT EXISTS subscriptions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    provider_customer_id TEXT,
    provider_subscription_id TEXT NOT NULL UNIQUE,
    tier TEXT NOT NULL REFERENCES plans(tier),
    status TEXT NOT NULL CHECK (
        status IN ('incomplete', 'trialing', 'active', 'past_due', 'canceled', 'unpaid')
    ),
    current_period_start TIMESTAMPTZ,
    current_period_end TIMESTAMPTZ,
    cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_status
    ON subscriptions (user_id, status);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
    id UUID PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
    error_code TEXT,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    UNIQUE (provider, provider_event_id)
);
