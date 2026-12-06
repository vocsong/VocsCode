CREATE TABLE sessions (
    id TEXT NOT NULL CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 512) PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('bot','job')),
    workspace TEXT CHECK (length(CAST(workspace AS BLOB)) BETWEEN 1 AND 131072),
    predecessor TEXT CHECK (length(CAST(predecessor AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id),
    successor TEXT CHECK (length(CAST(successor AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    controller TEXT CHECK (length(CAST(controller AS BLOB)) BETWEEN 1 AND 512),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    attempt_id TEXT CHECK (length(CAST(attempt_id AS BLOB)) BETWEEN 1 AND 512),
    admitted_turns INTEGER NOT NULL CHECK (admitted_turns >= 0),
    in_flight INTEGER NOT NULL CHECK (in_flight IN (0,1)),
    created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
    updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0),
    writer TEXT NOT NULL DEFAULT 'absent' CHECK (writer IN ('absent','live','unproven')),
    writer_reason TEXT CHECK ((writer='unproven') = (writer_reason IS NOT NULL)),
    writer_counter INTEGER NOT NULL DEFAULT 0 CHECK (writer_counter >= 0 AND (writer='absent' OR writer_counter > 0)),
    writer_stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (writer_stop_requested=0 OR (writer_stop_requested=1 AND writer='live')),
    native_ref TEXT,
    CHECK ((kind='job') = (workspace IS NOT NULL))
) STRICT;

CREATE INDEX sessions_in_flight ON sessions(id) WHERE in_flight=1;
CREATE INDEX sessions_live_writer ON sessions(id) WHERE writer='live';

CREATE TABLE events (
    session_id TEXT NOT NULL CHECK (length(CAST(session_id AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id),
    seq INTEGER NOT NULL CHECK (seq>0),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    ts_ms INTEGER NOT NULL CHECK (ts_ms >= 0),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('client','worker','engine')),
    actor_id TEXT CHECK (length(CAST(actor_id AS BLOB)) BETWEEN 1 AND 512),
    kind TEXT NOT NULL CHECK (kind IN ('session.created','session.superseded','control.changed','turn.admitted','attempt.phase','transcript','approval.requested','approval.decided','stop.requested','attempt.finished','attempt.unknown','attempt.reconciled','writer.started','writer.stop_requested','writer.stopped','writer.report_ignored','writer.reconciled')),
    data TEXT NOT NULL CHECK (length(CAST(data AS BLOB))<=25169920 AND json_valid(data) AND json_type(data)='object'),
    CHECK ((actor_type='engine') = (actor_id IS NULL)),
    PRIMARY KEY (session_id,seq)
) STRICT;

CREATE TABLE operations (
    id TEXT NOT NULL CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 512) PRIMARY KEY,
    session_id TEXT NOT NULL CHECK (length(CAST(session_id AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id),
    client_id TEXT NOT NULL CHECK (length(CAST(client_id AS BLOB)) BETWEEN 1 AND 512),
    intent_id TEXT NOT NULL CHECK (length(CAST(intent_id AS BLOB)) BETWEEN 1 AND 800),
    canonical TEXT NOT NULL CHECK (length(CAST(canonical AS BLOB)) BETWEEN 1 AND 4194304),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
    UNIQUE (client_id,intent_id)
) STRICT;

CREATE TABLE attempts (
    id TEXT NOT NULL CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 512) PRIMARY KEY,
    session_id TEXT NOT NULL CHECK (length(CAST(session_id AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id),
    phase TEXT NOT NULL CHECK (phase IN ('admitted','starting','running','awaiting_approval')),
    stop_operation TEXT CHECK (length(CAST(stop_operation AS BLOB)) BETWEEN 1 AND 512) REFERENCES operations(id) DEFERRABLE INITIALLY DEFERRED,
    outcome TEXT CHECK (outcome IN ('completed','failed','cancelled','unknown','interrupted')),
    reason TEXT CHECK (length(CAST(reason AS BLOB)) <= 4194304),
    writer_stopped INTEGER CHECK (writer_stopped IN (0,1)),
    awaiting_late INTEGER NOT NULL CHECK (awaiting_late IN (0,1)),
    created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
    updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0),
    CHECK (awaiting_late=0 OR outcome IS 'interrupted')
) STRICT;

CREATE INDEX attempts_reconciled ON attempts(session_id,id) WHERE awaiting_late=1;

CREATE TABLE approvals (
    id TEXT NOT NULL CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 512) PRIMARY KEY,
    attempt_id TEXT NOT NULL CHECK (length(CAST(attempt_id AS BLOB)) BETWEEN 1 AND 512) REFERENCES attempts(id),
    handle TEXT NOT NULL CHECK (length(CAST(handle AS BLOB))<=4194304),
    request TEXT NOT NULL CHECK (length(CAST(request AS BLOB))<=4194304 AND json_valid(request) AND json_type(request)='object'),
    created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
    closed_ms INTEGER CHECK (closed_ms >= 0),
    decision TEXT CHECK (decision IN ('allow_once','deny'))
) STRICT;

CREATE UNIQUE INDEX approvals_pending ON approvals(attempt_id) WHERE closed_ms IS NULL;

CREATE TABLE grants (
    client_id TEXT NOT NULL CHECK (length(CAST(client_id AS BLOB)) BETWEEN 1 AND 512),
    token TEXT NOT NULL CHECK (length(CAST(token AS BLOB)) BETWEEN 1 AND 512),
    scope TEXT NOT NULL CHECK (scope IN ('bot_create','workspace_create','session')),
    target TEXT NOT NULL CHECK (length(CAST(target AS BLOB)) <= 131072),
    can_view INTEGER NOT NULL CHECK (can_view IN (0,1)),
    can_control INTEGER NOT NULL CHECK (can_control IN (0,1)),
    can_approve INTEGER NOT NULL CHECK (can_approve IN (0,1)),
    created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
    revoked_ms INTEGER CHECK (revoked_ms >= 0),
    CHECK ((scope='bot_create') = (target='')),
    PRIMARY KEY (client_id,token,scope,target)
) STRICT;

CREATE TABLE workspaces (
    workspace TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(workspace AS BLOB)) BETWEEN 1 AND 131072),
    session_id TEXT NOT NULL CHECK (length(CAST(session_id AS BLOB)) BETWEEN 1 AND 512) REFERENCES sessions(id)
) STRICT;
