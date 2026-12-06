-- SyncEngine Production Upgrade: Auth, Invites, OCC Versioning, Audit Logs,
-- Yjs CRDT Documents & Version History, Rate Limiting, Sequence Pagination.

ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE workspaces ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public_demo';
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN updated_by TEXT;
ALTER TABLE messages ADD COLUMN seq INTEGER;
ALTER TABLE messages ADD COLUMN client_event_id TEXT;

CREATE TABLE IF NOT EXISTS workspace_invites (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    invite_code TEXT UNIQUE NOT NULL,
    email TEXT,
    role TEXT NOT NULL DEFAULT 'MEMBER',
    created_by TEXT NOT NULL,
    expires_at TIMESTAMP,
    accepted_by TEXT,
    accepted_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS collab_documents (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT 'Sprint Architecture Spec',
    content_text TEXT NOT NULL DEFAULT '',
    yjs_state_b64 TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS collab_doc_versions (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content_text TEXT NOT NULL,
    yjs_state_b64 TEXT NOT NULL,
    saved_by TEXT NOT NULL,
    saved_by_name TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS rate_limits (
    bucket_key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    request_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_board_pos ON tasks(board_id, position, created_at);
CREATE INDEX IF NOT EXISTS idx_msgs_ws_chan_seq ON messages(workspace_id, channel, seq DESC);
CREATE INDEX IF NOT EXISTS idx_audit_ws_created ON audit_logs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_doc_versions_ws ON collab_doc_versions(workspace_id, created_at DESC);

INSERT OR IGNORE INTO users (id, name, email, avatar, title, role)
VALUES ('usr-demo', 'Portfolio Demo Reviewer', 'demo@shreeharsha.online', 'https://api.dicebear.com/7.x/identicon/svg?seed=demo', 'Showcase Reviewer', 'ENGINEER');

INSERT OR IGNORE INTO workspace_members (id, workspace_id, user_id, role)
VALUES ('wm-demo-core', 'ws-core', 'usr-demo', 'MEMBER');

UPDATE messages SET seq = rowid WHERE seq IS NULL;
