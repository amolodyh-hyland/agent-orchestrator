-- name: GetMulticaRolePlan :one
SELECT document FROM multica_role_plans WHERE plan_id = ?;

-- name: FindMulticaRolePlanConfirmation :one
SELECT document FROM multica_role_plans WHERE confirmation_id = ?;

-- name: ListActiveMulticaRolePlans :many
SELECT document FROM multica_role_plans WHERE active = 1 ORDER BY plan_id;

-- name: ListSessionMulticaRolePlans :many
SELECT document FROM multica_role_plans WHERE project_id = ? AND session_id = ? ORDER BY rowid DESC LIMIT 20;

-- name: InsertMulticaRolePlan :exec
INSERT INTO multica_role_plans(plan_id, project_id, session_id, confirmation_id, active, version, document) VALUES (?, ?, ?, ?, 1, 0, ?);

-- name: UpdateMulticaRolePlan :execrows
UPDATE multica_role_plans SET version = ?, active = ?, document = ? WHERE plan_id = ? AND version = ?;

-- name: InsertMulticaRolePlanTransition :exec
INSERT INTO multica_role_plan_transitions(plan_id, version, state, document) VALUES (?, ?, ?, ?);

-- name: GetMulticaRolePlanProposal :one
SELECT document FROM multica_role_plan_proposals WHERE project_id = ? AND session_id = ?;

-- name: UpsertMulticaRolePlanProposal :exec
INSERT INTO multica_role_plan_proposals(project_id, session_id, document) VALUES (?, ?, ?)
ON CONFLICT(project_id, session_id) DO UPDATE SET document = excluded.document;

-- name: DeleteMulticaRolePlanProposal :exec
DELETE FROM multica_role_plan_proposals WHERE project_id = ? AND session_id = ?;

-- name: GetMulticaRolePlanResult :one
SELECT document FROM multica_role_plan_results WHERE plan_id = ? AND step_id = ?;

-- name: ListMulticaRolePlanResults :many
SELECT document FROM multica_role_plan_results WHERE plan_id = ? ORDER BY recorded_at, step_id;

-- name: InsertMulticaRolePlanResult :exec
INSERT INTO multica_role_plan_results(plan_id, step_id, document) VALUES (?, ?, ?);
