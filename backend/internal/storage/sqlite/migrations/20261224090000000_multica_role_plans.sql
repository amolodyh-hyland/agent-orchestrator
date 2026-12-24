-- +goose Up
CREATE TABLE multica_role_plans (
 plan_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 session_id TEXT NOT NULL,
 confirmation_id TEXT NOT NULL UNIQUE,
 active INTEGER NOT NULL CHECK (active IN (0, 1)),
 version INTEGER NOT NULL,
 document TEXT NOT NULL CHECK (json_valid(document))
);
CREATE INDEX multica_role_plans_active ON multica_role_plans(project_id) WHERE active = 1;
CREATE TABLE multica_role_plan_transitions (
 plan_id TEXT NOT NULL REFERENCES multica_role_plans(plan_id),
 version INTEGER NOT NULL,
 state TEXT NOT NULL,
 recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 document TEXT NOT NULL CHECK (json_valid(document)),
 PRIMARY KEY (plan_id, version)
);

-- +goose Down
DROP TABLE multica_role_plan_transitions;
DROP TABLE multica_role_plans;
