-- Pipeline Studio validation runs (pipeline_runs.py), shared through the
-- database like IT Checks runs (V003): the server that starts a run owns its
-- processes, writes every event here and heartbeats about once a second, so a
-- run keeps going when the browser closes or the session expires, and anyone
-- on any server can watch it, see it in the list, or ask it to stop.

CREATE TABLE pv_runs (
    id                 text        PRIMARY KEY,
    pipeline_id        text        NOT NULL,
    pipeline_name      text        NOT NULL DEFAULT '',
    db                 text        NOT NULL,                    -- validation config: insight7 | rimdocs | haq | lift
    phase              text        NOT NULL CHECK (phase IN ('prepare', 'run')),
    auto               boolean     NOT NULL DEFAULT false,      -- prepare that goes straight on to validate
    write              boolean     NOT NULL DEFAULT false,      -- appends the report to the IT Checks table
    started_by         text        NOT NULL DEFAULT '',
    started_by_email   text        NOT NULL DEFAULT '',
    started_at         timestamptz NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    status             text        NOT NULL DEFAULT 'running'
                       CHECK (status IN ('running', 'success', 'failed', 'stopped', 'lost')),
    ok                 boolean,
    seconds            numeric(10, 1),
    stop_requested_by  text,
    host               text        NOT NULL DEFAULT '',
    heartbeat_at       timestamptz NOT NULL DEFAULT now(),
    -- a review that checked out: "Confirm & validate" redeems it once, on any server
    review_token_hash  text,
    review_fingerprint text,
    review_expires_at  timestamptz,
    review_used_at     timestamptz
);
CREATE INDEX pv_runs_started_idx ON pv_runs (started_at DESC);
CREATE INDEX pv_runs_pipeline_idx ON pv_runs (pipeline_id, started_at DESC);
CREATE UNIQUE INDEX pv_runs_review_token_idx ON pv_runs (review_token_hash) WHERE review_token_hash IS NOT NULL;
-- One running validation per pipeline, across every server.
CREATE UNIQUE INDEX pv_runs_one_running_idx ON pv_runs (pipeline_id) WHERE finished_at IS NULL;

-- Every event the run sends the page (step, log, extract, plan, result, write,
-- error, done), in order, so a watcher can replay a run from any point.
CREATE TABLE pv_run_events (
    run_id  text        NOT NULL REFERENCES pv_runs (id) ON DELETE CASCADE,
    seq     integer     NOT NULL,
    ts      timestamptz NOT NULL,
    event   jsonb       NOT NULL,
    PRIMARY KEY (run_id, seq)
);
