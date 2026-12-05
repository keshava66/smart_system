-- System Logs: who an issue hit and on which portal page. One row per issue,
-- person and page, counted on every occurrence (system_log_events is only a
-- sample), so "people affected" and "pages affected" are exact. user_email is
-- '' when nobody was signed in to the request (startup, background work).
-- page is the page's breadcrumb name ("Data Quality Engine › IT Checks"), or
-- 'Outside the portal' / 'Background work' / 'Page not recorded'; path is the
-- last address seen on it, for a link back. Kept 30 days like the rest.

CREATE TABLE system_log_hits (
    fingerprint text        NOT NULL REFERENCES system_log_issues (fingerprint) ON DELETE CASCADE,
    user_email  text        NOT NULL,
    page        text        NOT NULL,
    path        text        NOT NULL DEFAULT '',
    first_seen  timestamptz NOT NULL,
    last_seen   timestamptz NOT NULL,
    n           bigint      NOT NULL,
    PRIMARY KEY (fingerprint, user_email, page)
);
CREATE INDEX system_log_hits_user_idx ON system_log_hits (user_email, last_seen DESC);
CREATE INDEX system_log_hits_page_idx ON system_log_hits (page, last_seen DESC);
CREATE INDEX system_log_hits_last_seen_idx ON system_log_hits (last_seen);

-- What was captured before this table existed: the kept samples, so the
-- people already affected show up straight away (counts are the samples').
INSERT INTO system_log_hits (fingerprint, user_email, page, path, first_seen, last_seen, n)
SELECT fingerprint,
       user_email,
       CASE WHEN context ? 'method' OR context ? 'page' THEN 'Page not recorded' ELSE 'Background work' END,
       COALESCE(max(context->>'page'), ''),
       min(occurred_at),
       max(occurred_at),
       count(*)
FROM system_log_events
GROUP BY 1, 2, 3;
