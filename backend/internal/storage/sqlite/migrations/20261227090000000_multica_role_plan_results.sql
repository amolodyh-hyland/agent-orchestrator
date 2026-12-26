-- +goose Up
CREATE TABLE multica_role_plan_results (
 plan_id TEXT NOT NULL REFERENCES multica_role_plans(plan_id),
 step_id TEXT NOT NULL,
 recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 document TEXT NOT NULL CHECK (json_valid(document)),
 PRIMARY KEY (plan_id, step_id)
);

-- +goose Down
DROP TABLE multica_role_plan_results;
