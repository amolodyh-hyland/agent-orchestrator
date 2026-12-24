-- +goose Up
DROP INDEX factory_run_current_evidence;
CREATE INDEX factory_run_current_evidence ON factory_run_evidence(run_id,
 CASE
 WHEN json_extract(document, '$.completion.repoName') IS NOT NULL THEN 'completion:' || json_extract(document, '$.completion.repoName')
 WHEN json_extract(document, '$.review.repoName') IS NOT NULL THEN 'review:' || json_extract(document, '$.review.repoName')
 WHEN json_extract(document, '$.ship.repoName') IS NOT NULL THEN 'ship:' || json_extract(document, '$.ship.repoName')
 WHEN json_extract(document, '$.build.repoName') IS NOT NULL THEN 'build:' || json_extract(document, '$.build.repoName')
 WHEN json_extract(document, '$.install.repoName') IS NOT NULL THEN 'install:' || json_extract(document, '$.install.repoName')
 WHEN json_extract(document, '$.kind') = 'created' THEN 'created'
 WHEN json_extract(document, '$.kind') = 'advance' THEN 'advance'
 ELSE 'decision' END, version);

-- +goose Down
DROP INDEX factory_run_current_evidence;
CREATE INDEX factory_run_current_evidence ON factory_run_evidence(run_id,
 CASE
 WHEN json_extract(document, '$.completion.repoName') IS NOT NULL THEN 'completion:' || json_extract(document, '$.completion.repoName')
 WHEN json_extract(document, '$.review.repoName') IS NOT NULL THEN 'review:' || json_extract(document, '$.review.repoName')
 WHEN json_extract(document, '$.ship.repoName') IS NOT NULL THEN 'ship:' || json_extract(document, '$.ship.repoName')
 WHEN json_extract(document, '$.kind') = 'created' THEN 'created'
 WHEN json_extract(document, '$.kind') = 'advance' THEN 'advance'
 ELSE 'decision' END, version);
