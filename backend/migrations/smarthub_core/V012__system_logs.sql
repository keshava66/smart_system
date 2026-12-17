-- System logs (Audit Log > System Logs): warnings and errors from the backend
-- and from people's browsers. Identical errors share one issue row, keyed by a
-- fingerprint. system_log_counts holds the exact count per hour (it feeds the
-- trends), system_log_events a capped sample of full occurrences with their
-- stack and context. Kept 30 days (system_logs.py RETENTION_DAYS).

CREATE TABLE system_log_issues (
    fingerprint text        PRIMARY KEY,
    source      text        NOT NULL CHECK (source IN ('backend', 'frontend')),
    level       text        NOT NULL CHECK (level IN ('warning', 'error', 'critical')),
    title       text        NOT NULL,
    culprit     text        NOT NULL DEFAULT '',
    first_seen  timestamptz NOT NULL,
    last_seen   timestamptz NOT NULL,
    occurrences bigint      NOT NULL DEFAULT 0,
    status      text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'muted')),
    status_by   text        NOT NULL DEFAULT '',
    status_at   timestamptz,
    reopened_at timestamptz,
    ai_result   jsonb,
    ai_by       text        NOT NULL DEFAULT '',
    ai_at       timestamptz
);
CREATE INDEX system_log_issues_last_seen_idx ON system_log_issues (last_seen DESC);

CREATE TABLE system_log_counts (
    fingerprint text        NOT NULL REFERENCES system_log_issues (fingerprint) ON DELETE CASCADE,
    hour        timestamptz NOT NULL,
    n           bigint      NOT NULL,
    PRIMARY KEY (fingerprint, hour)
);
CREATE INDEX system_log_counts_hour_idx ON system_log_counts (hour);

CREATE TABLE system_log_events (
    id          text        PRIMARY KEY,
    fingerprint text        NOT NULL REFERENCES system_log_issues (fingerprint) ON DELETE CASCADE,
    occurred_at timestamptz NOT NULL,
    level       text        NOT NULL,
    message     text        NOT NULL DEFAULT '',
    stack       text        NOT NULL DEFAULT '',
    context     jsonb       NOT NULL DEFAULT '{}',
    user_email  text        NOT NULL DEFAULT ''
);
CREATE INDEX system_log_events_fp_idx ON system_log_events (fingerprint, occurred_at DESC);
CREATE INDEX system_log_events_time_idx ON system_log_events (occurred_at);
