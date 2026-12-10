-- +goose Up
-- Foreign-key child indexes for fork tables that reference projects, so project delete and upsert do not scan them.
CREATE INDEX idx_project_context_snapshots_project ON project_context_snapshots (project_id);

-- +goose Down
DROP INDEX idx_project_context_snapshots_project;
