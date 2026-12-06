CREATE TABLE IF NOT EXISTS task_activity (
    sequence INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    from_status TEXT,
    to_status TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_activity_task ON task_activity(task_id, sequence);
CREATE TRIGGER IF NOT EXISTS record_task_creation AFTER INSERT ON tasks
BEGIN
    INSERT INTO task_activity(task_id, to_status) VALUES (NEW.id, NEW.status);
END;
CREATE TRIGGER IF NOT EXISTS record_task_move AFTER UPDATE OF status ON tasks
WHEN OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO task_activity(task_id, from_status, to_status) VALUES (NEW.id, OLD.status, NEW.status);
END;
