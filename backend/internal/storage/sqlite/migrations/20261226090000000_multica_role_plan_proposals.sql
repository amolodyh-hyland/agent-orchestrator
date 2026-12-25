-- +goose Up
CREATE TABLE multica_role_plan_proposals (
 project_id TEXT NOT NULL,
 session_id TEXT NOT NULL,
 document TEXT NOT NULL CHECK (json_valid(document)),
 PRIMARY KEY (project_id, session_id)
);

-- +goose Down
DROP TABLE multica_role_plan_proposals;
