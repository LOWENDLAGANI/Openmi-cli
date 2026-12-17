-- Per-provider / per-model priority queue settings for /functions/v1/chat.
-- Supports hybrid SSE waiting + resumable queue tickets, strict Ultra > Paid > Free priority
-- with reserved Free slots, and automatic AIMD throttling on upstream HTTP 429.

alter table public.app_settings
    add column if not exists queue_enabled boolean not null default true,
    add column if not exists queue_default_provider_concurrency integer not null default 25
        check (queue_default_provider_concurrency >= 1 and queue_default_provider_concurrency <= 1000),
    add column if not exists queue_free_reserved_pct integer not null default 20
        check (queue_free_reserved_pct >= 0 and queue_free_reserved_pct <= 80),
    add column if not exists queue_sse_wait_secs integer not null default 25
        check (queue_sse_wait_secs >= 5 and queue_sse_wait_secs <= 90),
    add column if not exists queue_max_depth integer not null default 250
        check (queue_max_depth >= 10 and queue_max_depth <= 5000),
    add column if not exists queue_provider_overrides jsonb not null default '{}'::jsonb;
