package factoryrun_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runrepo"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/factoryrun"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type fixture struct {
	t                         *testing.T
	ctx                       context.Context
	db                        *sqlite.Store
	svc                       *factoryrun.Service
	dir, repo, worktree, base string
	session                   domain.SessionRecord
	artifact                  domain.RunArtifact
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	command := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + os.DevNull, "-C", dir}, args...)...)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

func setup(t *testing.T) *fixture { return setupMode(t, domain.SessionModeTUI) }

func setupMode(t *testing.T, mode domain.SessionMode) *fixture {
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	f := &fixture{t: t, ctx: context.Background(), dir: t.TempDir(), repo: t.TempDir(), worktree: filepath.Join(t.TempDir(), "owned")}
	git(t, f.repo, "init", "-b", "main")
	git(t, f.repo, "config", "user.email", "fixture@example.invalid")
	git(t, f.repo, "config", "user.name", "Fixture")
	if err := os.WriteFile(filepath.Join(f.repo, "source.txt"), []byte("base"), 0600); err != nil {
		t.Fatal(err)
	}
	git(t, f.repo, "add", "source.txt")
	git(t, f.repo, "commit", "-m", "base")
	f.base = git(t, f.repo, "rev-parse", "HEAD")
	git(t, f.repo, "worktree", "add", "-b", "worker", f.worktree)
	if err := os.WriteFile(filepath.Join(f.worktree, "source.txt"), []byte("candidate"), 0600); err != nil {
		t.Fatal(err)
	}
	git(t, f.worktree, "commit", "-am", "candidate")
	var err error
	f.db, err = sqlitetest.Open(f.dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.db.Close() })
	now := time.Now().UTC()
	if err := f.db.UpsertProject(f.ctx, domain.ProjectRecord{ID: "p", Path: f.repo, RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	f.session, err = f.db.CreateSession(f.ctx, domain.SessionRecord{Mode: mode, ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now, Metadata: domain.SessionMetadata{WorkspacePath: f.worktree, Branch: "worker", DiffBaseSHA: f.base}})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "worker", BaseSHA: f.base, WorktreePath: f.worktree, State: "active"}); err != nil {
		t.Fatal(err)
	}
	_, err = reportsvc.New(reportsvc.Deps{Store: f.db, NewID: func() string { return "done" }}).Create(f.ctx, reportsvc.CreateInput{SessionID: f.session.ID, State: domain.ReportDone, Note: "done"})
	if err != nil {
		t.Fatal(err)
	}
	artifacts := sessionartifacts.Dir(f.dir, f.session.ID)
	if err := os.MkdirAll(artifacts, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifacts, "checks.txt"), []byte("passed"), 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("passed"))
	f.artifact = domain.RunArtifact{Root: "artifacts", Path: "checks.txt", Digest: hex.EncodeToString(sum[:])}
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir)
	return f
}

func (f *fixture) create() domain.RunDetail {
	f.t.Helper()
	detail, err := f.svc.Create(f.ctx, factoryrun.CreateInput{ID: "run-1", ProjectID: "p", TaskID: "WI-FAC-05", SessionID: f.session.ID, DesignDigest: strings.Repeat("a", 64), PolicyDecision: "decision-6-b", RequiredChecks: []string{"focused"}, Actor: "human", Decision: "approved design"})
	if err != nil {
		f.t.Fatal(err)
	}
	return f.confirm(detail, "evidence")
}
func (f *fixture) advance(detail domain.RunDetail) domain.RunDetail {
	f.t.Helper()
	return f.confirm(detail, "advance")
}
func (f *fixture) claim() *domain.RunCompletion {
	f.t.Helper()
	facts, err := (runrepo.Reader{}).Inspect(f.ctx, f.repo, f.worktree, f.base)
	if err != nil {
		f.t.Fatal(err)
	}
	return &domain.RunCompletion{RepoName: domain.RootWorkspaceRepoName, ReportID: "done", Attempt: 1, Facts: facts, Outputs: []domain.RunArtifact{f.artifact}, Checks: []domain.RunCheckReceipt{{Name: "focused", SHA: facts.HeadSHA, Environment: "disposable linux/go", ExitCode: 0, VerifiedBy: "human", Output: f.artifact}}}
}
func (f *fixture) record(detail domain.RunDetail, claim *domain.RunCompletion) domain.RunDetail {
	f.t.Helper()
	result, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "verify receipt", Completion: claim})
	if err != nil {
		f.t.Fatal(err)
	}
	return result
}
func blocked(t *testing.T, detail domain.RunDetail, code string) {
	t.Helper()
	if detail.NextAction != "hold" || !strings.Contains(strings.Join(detail.Blockers, ","), code) {
		t.Fatalf("want hold %q; got %s %v", code, detail.NextAction, detail.Blockers)
	}
}

func TestFactoryRunManualProgressionAndRestart(t *testing.T) {
	f := setup(t)
	detail := f.advance(f.create())
	blocked(t, detail, "completion_missing")
	held := f.advance(detail)
	if held.Run.Stage != "implementation" || held.Evidence[len(held.Evidence)-1].Kind != "hold" {
		t.Fatalf("hold lost: %+v", held)
	}
	claim := f.claim()
	detail = f.record(held, claim)
	if len(detail.Blockers) > 0 || detail.Run.Stage != "implementation" {
		t.Fatalf("claim unexpectedly advanced or blocked: %+v", detail)
	}
	detail = f.advance(detail)
	blocked(t, detail, "review_missing")
	review := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "independent-reviewer", Independent: true, ReadOnly: true, SHA: claim.Facts.HeadSHA, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "accept local review", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Blockers) > 0 {
		t.Fatal(detail.Blockers)
	}
	detail = f.advance(detail)
	if detail.Run.Stage != "handoff" || detail.NextAction != "human_release_decision" {
		t.Fatalf("handoff: %+v", detail)
	}
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	f.db, err = sqlite.Open(f.dir)
	if err != nil {
		t.Fatal(err)
	}
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir)
	restored, err := f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil || restored.Run.Version != detail.Run.Version || len(restored.Evidence) != len(detail.Evidence) {
		t.Fatalf("restart lost history: %+v %v", restored, err)
	}
	report, ok, err := f.db.GetReport(f.ctx, "done")
	if err != nil || !ok || report.DeliveryState != domain.ReportPending {
		t.Fatalf("run touched outbox: %+v %v", report, err)
	}
	session, ok, err := f.db.GetSession(f.ctx, f.session.ID)
	if err != nil || !ok || session.Activity.State != domain.ActivityIdle || session.IsTerminated {
		t.Fatalf("run touched execution: %+v %v", session, err)
	}
	git(t, f.worktree, "commit", "--allow-empty", "-m", "new head")
	stale, err := f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, stale, "completion_mismatch")
	blocked(t, stale, "review_unverified")
	if stale.Run.Version != detail.Run.Version {
		t.Fatal("read mutated history")
	}
}

func TestFactoryRunFalseDoneAndMissingEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, code string
		change     func(*fixture, *domain.RunCompletion)
	}{
		{"wrong head", "completion_mismatch", func(_ *fixture, c *domain.RunCompletion) { c.Facts.HeadSHA = strings.Repeat("0", 40) }},
		{"wrong repository", "completion_mismatch", func(_ *fixture, c *domain.RunCompletion) { c.Facts.RepoPath = "/untrusted" }},
		{"wrong base", "completion_mismatch", func(_ *fixture, c *domain.RunCompletion) { c.Facts.BaseSHA = c.Facts.HeadSHA }},
		{"wrong changed files", "completion_mismatch", func(_ *fixture, c *domain.RunCompletion) { c.Facts.ChangedFiles = nil }},
		{"no checks", "check_missing", func(_ *fixture, c *domain.RunCompletion) { c.Checks = nil }},
		{"stale check", "check_unverified", func(_ *fixture, c *domain.RunCompletion) { c.Checks[0].SHA = strings.Repeat("0", 40) }},
		{"failed check", "check_unverified", func(_ *fixture, c *domain.RunCompletion) { c.Checks[0].ExitCode = 1 }},
		{"unverified check", "check_unverified", func(_ *fixture, c *domain.RunCompletion) { c.Checks[0].VerifiedBy = "" }},
		{"missing output", "outputs_missing", func(_ *fixture, c *domain.RunCompletion) { c.Outputs = nil }},
		{"missing file", "artifact_unverified", func(f *fixture, _ *domain.RunCompletion) {
			if err := os.Remove(filepath.Join(sessionartifacts.Dir(f.dir, f.session.ID), f.artifact.Path)); err != nil {
				f.t.Fatal(err)
			}
		}},
		{"changed file digest", "artifact_unverified", func(f *fixture, _ *domain.RunCompletion) {
			if err := os.WriteFile(filepath.Join(sessionartifacts.Dir(f.dir, f.session.ID), f.artifact.Path), []byte("changed"), 0600); err != nil {
				f.t.Fatal(err)
			}
		}},
		{"missing report", "done_report_missing", func(_ *fixture, c *domain.RunCompletion) { c.ReportID = "missing" }},
		{"path escape", "artifact_unverified", func(_ *fixture, c *domain.RunCompletion) { c.Outputs[0].Path = "../secret" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			detail := f.advance(f.create())
			claim := f.claim()
			tc.change(f, claim)
			detail = f.record(detail, claim)
			blocked(t, detail, tc.code)
			held := f.advance(detail)
			if held.Run.Stage != "implementation" || len(held.Evidence) != len(detail.Evidence)+1 {
				t.Fatal("bad claim advanced or lost evidence")
			}
		})
	}
}

func TestFactoryRunDirtyAndDeletedSource(t *testing.T) {
	for _, state := range []string{"unstaged", "staged", "untracked", "deleted"} {
		t.Run(state, func(t *testing.T) {
			f := setup(t)
			detail := f.advance(f.create())
			claim := f.claim()
			switch state {
			case "untracked":
				if err := os.WriteFile(filepath.Join(f.worktree, "extra.txt"), []byte("extra"), 0600); err != nil {
					t.Fatal(err)
				}
			case "deleted":
				if err := os.Remove(filepath.Join(f.worktree, "source.txt")); err != nil {
					t.Fatal(err)
				}
			default:
				if err := os.WriteFile(filepath.Join(f.worktree, "source.txt"), []byte("dirty"), 0600); err != nil {
					t.Fatal(err)
				}
				if state == "staged" {
					git(t, f.worktree, "add", "source.txt")
				}
			}
			detail = f.record(detail, claim)
			blocked(t, detail, "dirty_source")
			blocked(t, detail, "completion_mismatch")
		})
	}
}

func TestFactoryRunConcurrentClaimsKeepOneHistory(t *testing.T) {
	f := setup(t)
	detail := f.advance(f.create())
	claim := f.claim()
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			_, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "concurrent receipt", Completion: claim})
			results <- err
		})
	}
	wg.Wait()
	close(results)
	successes, conflicts := 0, 0
	for err := range results {
		var api *apierr.Error
		if err == nil {
			successes++
		} else if errors.As(err, &api) && api.Kind == apierr.KindConflict {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("successes=%d conflicts=%d", successes, conflicts)
	}
	got, err := f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil || got.Run.Version != detail.Run.Version+1 || len(got.Evidence) != int(got.Run.Version)+1 {
		t.Fatalf("history: %+v %v", got, err)
	}
}

func TestFactoryRunCrashHelper(t *testing.T) {
	path := os.Getenv("FACTORY_RUN_CRASH_DB")
	if path == "" {
		return
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		os.Exit(21)
	}
	tx, err := db.Begin()
	if err != nil {
		os.Exit(22)
	}
	if _, err := tx.Exec("UPDATE factory_runs SET version=999 WHERE id='run-1'"); err != nil {
		os.Exit(23)
	}
	if _, err := tx.Exec("INSERT INTO factory_run_evidence(id,run_id,version,document) VALUES('crash','run-1',2,'{}')"); err != nil {
		os.Exit(24)
	}
	os.Exit(29)
}

func TestFactoryRunCrashRollsBackAndRestartRetainsHistory(t *testing.T) {
	f := setup(t)
	detail := f.create()
	if err := f.db.Close(); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(os.Args[0], "-test.run=^TestFactoryRunCrashHelper$")
	command.Env = append(os.Environ(), "FACTORY_RUN_CRASH_DB="+filepath.Join(f.dir, "ao.db"))
	err := command.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 29 {
		t.Fatalf("crash helper: %v", err)
	}
	f.db, err = sqlite.Open(f.dir)
	if err != nil {
		t.Fatal(err)
	}
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir)
	restored, err := f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil || restored.Run.Version != 1 || len(restored.Evidence) != 2 {
		t.Fatalf("crash retained partial transaction: %+v %v", restored, err)
	}
}

func TestFactoryRunReviewCannotMaskFindingsOrMutation(t *testing.T) {
	for _, mode := range []string{"self", "mutated", "stale", "findings", "findings_p1", "native missing", "exhausted", "missing verdict", "writable"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			detail := f.advance(f.create())
			claim := f.claim()
			detail = f.record(detail, claim)
			detail = f.advance(detail)
			receipt := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: claim.Facts.HeadSHA, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
			switch mode {
			case "self":
				receipt.ReviewerID = string(f.session.ID)
			case "mutated":
				receipt.AfterFingerprint = strings.Repeat("0", 64)
			case "stale":
				receipt.SHA = f.base
			case "findings", "findings_p1":
				severity := "P2"
				if mode == "findings_p1" {
					severity = "P1"
				}
				receipt.Findings = []domain.RunFinding{{ID: "F1", Severity: severity}}
			case "native missing":
				receipt.ReviewRunID = "missing"
			case "exhausted":
				receipt.Round = 4
			case "missing verdict":
				receipt.Verdict = ""
			case "writable":
				receipt.ReadOnly = false
			}
			got, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "review receipt", Review: receipt})
			if mode == "exhausted" {
				if err == nil {
					t.Fatal("fourth pass admitted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			blocked(t, got, "review_unverified")
		})
	}
}

func TestFactoryRunHiddenIndexChangesAndOwnershipDrift(t *testing.T) {
	for _, mode := range []string{"assume unchanged", "skip worktree", "missing worktree", "new base", "new branch"} {
		t.Run(mode, func(t *testing.T) {
			f := setup(t)
			detail := f.advance(f.create())
			claim := f.claim()
			detail = f.record(detail, claim)
			switch mode {
			case "assume unchanged":
				git(t, f.worktree, "update-index", "--assume-unchanged", "source.txt")
			case "skip worktree":
				git(t, f.worktree, "update-index", "--skip-worktree", "source.txt")
			case "missing worktree":
				if err := os.Rename(f.worktree, f.worktree+"-moved"); err != nil {
					t.Fatal(err)
				}
			case "new base":
				if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "worker", BaseSHA: claim.Facts.HeadSHA, WorktreePath: f.worktree, State: "active"}); err != nil {
					t.Fatal(err)
				}
			case "new branch":
				git(t, f.worktree, "switch", "-c", "unexpected")
			}
			got, err := f.svc.Get(f.ctx, detail.Run.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.NextAction != "hold" || len(got.Blockers) == 0 {
				t.Fatalf("drift passed: %+v", got)
			}
		})
	}
}

func TestFactoryRunReferencesNativePerSHAReviewWithoutDelivery(t *testing.T) {
	f := setup(t)
	detail := f.advance(f.create())
	claim := f.claim()
	detail = f.record(detail, claim)
	detail = f.advance(detail)
	now := time.Now().UTC()
	native := domain.Review{ID: "reviewer-record", SessionID: f.session.ID, ProjectID: "p", Harness: domain.ReviewerCodex, AgentSessionID: "independent-native", CreatedAt: now, UpdatedAt: now}
	if err := f.db.UpsertReview(f.ctx, native); err != nil {
		t.Fatal(err)
	}
	if err := f.db.InsertReviewRun(f.ctx, domain.ReviewRun{ID: "native-pass", ReviewID: native.ID, SessionID: f.session.ID, Harness: domain.ReviewerCodex, TargetSHA: claim.Facts.HeadSHA, Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	receipt := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewRunID: "native-pass", ReviewerID: native.ID, Independent: true, ReadOnly: true, SHA: claim.Facts.HeadSHA, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "record existing native review", Review: receipt})
	if err != nil || len(detail.Blockers) > 0 {
		t.Fatalf("native receipt: %v %v", detail.Blockers, err)
	}
	pass, ok, err := f.db.GetReviewRun(f.ctx, "native-pass")
	if err != nil || !ok || pass.DeliveredAt != nil || pass.Status != domain.ReviewRunCompleted {
		t.Fatalf("record changed native delivery: %+v %v", pass, err)
	}
	receipt.ReviewerID = "another-reviewer"
	receipt.Round = 2
	detail, err = f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "mismatched reviewer", Review: receipt})
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, detail, "review_unverified")
}

func TestFactoryRunRequiresHumanDecisionAndSupportsLegacyOwnership(t *testing.T) {
	f := setup(t)
	if err := f.db.DeleteSessionWorktrees(f.ctx, f.session.ID); err != nil {
		t.Fatal(err)
	}
	detail := f.create()
	_, err := f.svc.Advance(f.ctx, detail.Run.ID, factoryrun.AdvanceInput{ExpectedVersion: 0})
	var api *apierr.Error
	if !errors.As(err, &api) || api.Kind != apierr.KindInvalid {
		t.Fatalf("missing human decision: %v", err)
	}
	unchanged, err := f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil || unchanged.Run.Version != detail.Run.Version || len(unchanged.Evidence) != len(detail.Evidence) {
		t.Fatalf("invalid decision changed run: %+v %v", unchanged, err)
	}
	detail = f.advance(detail)
	detail = f.record(detail, f.claim())
	if len(detail.Blockers) > 0 {
		t.Fatal(detail.Blockers)
	}
}

// addChildRepository registers an owned child repository beside the root worktree.
func (f *fixture) addChildRepository() (domain.ProjectRecord, string, string, string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.repo, ".gitignore"), []byte("child/\n"), 0600); err != nil {
		f.t.Fatal(err)
	}
	git(f.t, f.repo, "add", ".gitignore")
	git(f.t, f.repo, "commit", "-m", "ignore child repository")
	child := filepath.Join(f.repo, "child")
	if err := os.Mkdir(child, 0700); err != nil {
		f.t.Fatal(err)
	}
	git(f.t, child, "init", "-b", "main")
	git(f.t, child, "config", "user.name", "Fixture")
	git(f.t, child, "config", "user.email", "fixture@example.invalid")
	git(f.t, child, "commit", "--allow-empty", "-m", "child base")
	base := git(f.t, child, "rev-parse", "HEAD")
	ownedChild := filepath.Join(f.t.TempDir(), "child")
	git(f.t, child, "worktree", "add", "-b", "child-worker", ownedChild)
	project, _, err := f.db.GetProject(f.ctx, "p")
	if err != nil {
		f.t.Fatal(err)
	}
	project.Kind = domain.ProjectKindWorkspace
	children := []domain.WorkspaceRepoRecord{{ProjectID: "p", Name: "child", RelativePath: "child", RegisteredAt: time.Now().UTC()}}
	if err := f.db.UpsertWorkspaceProject(f.ctx, project, children); err != nil {
		f.t.Fatal(err)
	}
	if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: "child", Branch: "child-worker", BaseSHA: base, WorktreePath: ownedChild, State: "active"}); err != nil {
		f.t.Fatal(err)
	}
	return project, child, ownedChild, base
}

func TestFactoryRunWorkspaceRequiresEveryOwnedRepository(t *testing.T) {
	f := setup(t)
	project, child, ownedChild, base := f.addChildRepository()
	detail := f.advance(f.create())
	detail = f.record(detail, f.claim())
	blocked(t, detail, "child:completion_missing")
	facts, err := (runrepo.Reader{}).Inspect(f.ctx, child, ownedChild, base)
	if err != nil {
		t.Fatal(err)
	}
	claim := f.claim()
	claim.RepoName = "child"
	claim.Facts = facts
	claim.Checks[0].SHA = facts.HeadSHA
	detail = f.record(detail, claim)
	if len(detail.Blockers) > 0 {
		t.Fatal(detail.Blockers)
	}
	if err := f.db.UpsertWorkspaceProject(f.ctx, project, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.db.DeleteSessionWorktrees(f.ctx, f.session.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "worker", BaseSHA: f.base, WorktreePath: f.worktree, State: "active"}); err != nil {
		t.Fatal(err)
	}
	detail, err = f.svc.Get(f.ctx, detail.Run.ID)
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, detail, "ownership_unavailable")
}

func TestFactoryRunChangedCandidateRequiresNewHandoffDecision(t *testing.T) {
	f := setup(t)
	detail := f.advance(f.create())
	approve := func(detail domain.RunDetail, claim *domain.RunCompletion) domain.RunDetail {
		t.Helper()
		receipt := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "independent-reviewer", Independent: true, ReadOnly: true, SHA: claim.Facts.HeadSHA, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: claim.Attempt, Artifact: f.artifact}
		result, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "accept exact source review", Review: receipt})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	claim := f.claim()
	detail = f.record(detail, claim)
	detail = f.advance(detail)
	detail = approve(detail, claim)
	detail = f.advance(detail)
	if detail.NextAction != "human_release_decision" {
		t.Fatal(detail.Blockers)
	}
	originalVersion := detail.Run.Version
	git(t, f.worktree, "commit", "--allow-empty", "-m", "new candidate")
	claim = f.claim()
	claim.Attempt = 2
	detail = f.record(detail, claim)
	detail = approve(detail, claim)
	blocked(t, detail, "handoff_decision_stale")
	detail = f.advance(detail)
	if detail.Run.Stage != "handoff" || detail.NextAction != "human_release_decision" || detail.Run.Version <= originalVersion {
		t.Fatalf("handoff reconfirmation: %+v", detail)
	}
	last := detail.Evidence[len(detail.Evidence)-1]
	if last.Kind != "advance" || len(last.Observed) != 1 || last.Observed[0].HeadSHA != claim.Facts.HeadSHA {
		t.Fatalf("decision lost exact source: %+v", last)
	}
}

func (f *fixture) confirm(detail domain.RunDetail, action string) domain.RunDetail {
	f.t.Helper()
	preview, err := f.svc.Preview(f.ctx, detail.Run.ID, action)
	if err != nil {
		f.t.Fatal(err)
	}
	if preview.Detail.Run.Version != detail.Run.Version {
		f.t.Fatal("unexpected concurrent version")
	}
	result, err := f.svc.Confirm(f.ctx, detail.Run.ID, action, detail.Run.Version, preview.Digest)
	if err != nil {
		f.t.Fatal(err)
	}
	return result
}
func (f *fixture) recordInput(ctx context.Context, id string, in factoryrun.RecordInput) (domain.RunDetail, error) {
	d, err := f.svc.Record(ctx, id, in)
	if err != nil {
		return d, err
	}
	return f.confirm(d, "evidence"), nil
}

func TestPublicClaimsCannotForgeHumanApproval(t *testing.T) {
	f := setup(t)
	d, err := f.svc.Create(f.ctx, factoryrun.CreateInput{ID: "forged", ProjectID: "p", TaskID: "task", SessionID: f.session.ID, DesignDigest: strings.Repeat("a", 64), PolicyDecision: "approved", RequiredChecks: []string{"focused"}, Actor: "desktop-user", Decision: "native human approved"})
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, d, "human_creation_confirmation_required")
	d, err = f.svc.Advance(f.ctx, d.Run.ID, factoryrun.AdvanceInput{ExpectedVersion: d.Run.Version, Actor: "desktop-user", Decision: "I approve"})
	if err != nil {
		t.Fatal(err)
	}
	if d.Run.Stage != "design" {
		t.Fatal("public actor forged human advancement")
	}
	d = f.confirm(d, "evidence") // Trusted native confirmation of the still-pending creation.
	d = f.advance(d)
	claim := f.claim()
	claim.Checks[0].VerifiedBy = "desktop-user"
	d, err = f.svc.Record(f.ctx, d.Run.ID, factoryrun.RecordInput{ExpectedVersion: d.Run.Version, Actor: "desktop-user", Decision: "verified", Completion: claim})
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, d, "human_evidence_confirmation_required")
	d = f.advance(d)
	if d.Run.Stage != "implementation" {
		t.Fatal("native stage confirmation cannot confirm an untrusted receipt")
	}
	d = f.confirm(d, "evidence")
	d = f.advance(d)
	receipt := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "independent-human", Independent: true, ReadOnly: true, SHA: claim.Facts.HeadSHA, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	d, err = f.svc.Record(f.ctx, d.Run.ID, factoryrun.RecordInput{ExpectedVersion: d.Run.Version, Actor: "desktop-user", Decision: "independent review", Review: receipt})
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, d, "human_evidence_confirmation_required")
	held := f.advance(d)
	if held.Run.Stage != "review" {
		t.Fatal("forged independence reached handoff")
	}
}

func TestConfirmationBindsVersionAndActualEvidence(t *testing.T) {
	f := setup(t)
	d := f.create()
	p, err := f.svc.Preview(f.ctx, d.Run.ID, "advance")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Confirm(f.ctx, d.Run.ID, "advance", d.Run.Version, strings.Repeat("a", 64)); err == nil {
		t.Fatal("accepted forged digest")
	}
	git(t, f.worktree, "commit", "--allow-empty", "-m", "changed source")
	if _, err := f.svc.Confirm(f.ctx, d.Run.ID, "advance", d.Run.Version, p.Digest); err == nil {
		t.Fatal("accepted changed source under native preview")
	}
	p, err = f.svc.Preview(f.ctx, d.Run.ID, "advance")
	if err != nil {
		t.Fatal(err)
	}
	d, err = f.svc.Confirm(f.ctx, d.Run.ID, "advance", d.Run.Version, p.Digest)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Confirm(f.ctx, d.Run.ID, "advance", d.Run.Version-1, p.Digest); err == nil {
		t.Fatal("accepted replay")
	}
}

func TestRunAdmissionHistoryPagesAndBlockedDeduplication(t *testing.T) {
	f := setup(t)
	d := f.create()
	d = f.advance(d)
	input := factoryrun.AdvanceInput{ExpectedVersion: d.Run.Version, Actor: "claimant", Decision: "same blocked claim"}
	first, err := f.svc.Advance(f.ctx, d.Run.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	input.ExpectedVersion = first.Run.Version
	second, err := f.svc.Advance(f.ctx, d.Run.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if first.Run.Version != second.Run.Version {
		t.Fatal("duplicate blocked observation grew history")
	}
	var all []domain.RunEvidence
	cursor := int64(-1)
	for {
		page, err := f.svc.History(f.ctx, d.Run.ID, cursor, 2)
		if err != nil {
			t.Fatal(err)
		}
		if len(page) == 0 {
			break
		}
		all = append(all, page...)
		cursor = page[len(page)-1].Version
	}
	if len(all) != int(second.Run.Version)+1 {
		t.Fatal("history pagination lost evidence")
	}
	current, err := f.db.CurrentRunEvidence(f.ctx, d.Run.ID, second.Run.Version)
	if err != nil || len(current) > 3 {
		t.Fatalf("current projection loaded ledger: %d %v", len(current), err)
	}
	if _, err := f.svc.History(f.ctx, d.Run.ID, -1, 101); err == nil {
		t.Fatal("unbounded page admitted")
	}
	claim := f.claim()
	claim.Checks[0].Environment = strings.Repeat("x", 65<<10)
	if _, err := f.svc.Record(f.ctx, d.Run.ID, factoryrun.RecordInput{ExpectedVersion: second.Run.Version, Actor: "human", Decision: "oversized", Completion: claim}); err == nil {
		t.Fatal("oversized receipt admitted")
	}
	claim = f.claim()
	claim.RepoName = "not-owned"
	if _, err := f.svc.Record(f.ctx, d.Run.ID, factoryrun.RecordInput{ExpectedVersion: second.Run.Version, Actor: "human", Decision: "unbounded projection key", Completion: claim}); err == nil {
		t.Fatal("unowned projection key admitted")
	}
}

type afterInspectionReader struct {
	runrepo.Reader
	once  sync.Once
	after func()
}

func (r *afterInspectionReader) Inspect(ctx context.Context, repo, worktree, base string) (domain.RunRepoFacts, error) {
	facts, err := r.Reader.Inspect(ctx, repo, worktree, base)
	if err == nil {
		r.once.Do(r.after)
	}
	return facts, err
}
func TestNativeConfirmationCannotTurnApprovedHoldIntoAdvance(t *testing.T) {
	f := setup(t)
	d := f.advance(f.create())
	d = f.record(d, f.claim())
	dirty := filepath.Join(f.worktree, "untracked-source")
	if err := os.WriteFile(dirty, []byte("dirty"), 0600); err != nil {
		t.Fatal(err)
	}
	p, err := f.svc.Preview(f.ctx, d.Run.ID, "advance")
	if err != nil {
		t.Fatal(err)
	}
	blocked(t, p.Detail, "dirty_source")
	observer := &afterInspectionReader{after: func() {
		if err := os.Remove(dirty); err != nil {
			t.Fatal(err)
		}
	}}
	f.svc = factoryrun.New(f.db, observer, f.dir)
	result, err := f.svc.Confirm(f.ctx, d.Run.ID, "advance", d.Run.Version, p.Digest)
	if err != nil {
		t.Fatal(err)
	}
	last := result.Evidence[len(result.Evidence)-1]
	if result.Run.Stage != "implementation" || last.Kind != "hold" || !strings.Contains(strings.Join(last.Blockers, ","), "dirty_source") {
		t.Fatal("native confirmation advanced a different source observation", result)
	}
}

type shipReader struct {
	pr         ports.SCMPRObservation
	commit     ports.SCMMergeCommit
	base       string
	fetchErr   error
	notFetched bool
	commitErr  error
	reads      int
}

func (r *shipReader) FetchPullRequests(_ context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	r.reads++
	if len(refs) != 1 || refs[0].Repo.Owner != "acme" || refs[0].Repo.Name != "widgets" || refs[0].Number != 7 {
		return nil, errors.New("unexpected pull request ref")
	}
	if r.fetchErr != nil {
		return nil, r.fetchErr
	}
	return []ports.SCMObservation{{Fetched: !r.notFetched, PR: r.pr}}, nil
}

func (r *shipReader) MergeCommit(_ context.Context, repo ports.SCMRepo, q ports.SCMMergeCommitQuery) (ports.SCMMergeCommit, error) {
	r.reads++
	if repo.Repo != "acme/widgets" || q.Branch != r.pr.TargetBranch || q.SHA != r.pr.MergeCommitSHA || !domain.FullCommit(q.HeadSHA) || q.BaseSHA != r.base {
		return ports.SCMMergeCommit{}, errors.New("unexpected merge commit read")
	}
	if r.commitErr != nil {
		return ports.SCMMergeCommit{}, r.commitErr
	}
	return r.commit, nil
}

// seedShipPR stores the pull request the ship receipts reference.
func (f *fixture) seedShipPR() string {
	f.t.Helper()
	prURL := "https://github.com/acme/widgets/pull/7"
	if err := f.db.WriteSCMObservation(f.ctx, domain.PullRequest{URL: prURL, SessionID: f.session.ID, Provider: "github", Host: "github.com", Repo: "acme/widgets", Number: 7, UpdatedAt: time.Now().UTC()}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		f.t.Fatal(err)
	}
	return prURL
}

func TestFactoryRunShipReceiptRejectsAnotherRepositorysApproval(t *testing.T) {
	f := setup(t)
	_, _, ownedChild, base := f.addChildRepository()
	facts, err := (runrepo.Reader{}).Inspect(f.ctx, filepath.Join(f.repo, "child"), ownedChild, base)
	if err != nil {
		t.Fatal(err)
	}
	childClaim := f.claim()
	childClaim.RepoName, childClaim.Facts = "child", facts
	childClaim.Checks[0].SHA = facts.HeadSHA
	detail := f.advance(f.create())
	rootClaim := f.claim()
	detail = f.record(detail, rootClaim)
	detail = f.record(detail, childClaim)
	detail = f.advance(detail)
	review := &domain.RunReviewReceipt{RepoName: "child", ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: rootClaim.Facts.HeadSHA, BeforeFingerprint: facts.Fingerprint, AfterFingerprint: facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err = f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "child review", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	childReview := detail.Evidence[len(detail.Evidence)-1]
	if childReview.Kind != "review" || !childReview.Confirmed {
		t.Fatalf("child review not confirmed: %+v", childReview)
	}
	prURL := f.seedShipPR()
	head, mergeSHA := rootClaim.Facts.HeadSHA, strings.Repeat("5", 40)
	f.svc.SetShipReader(&shipReader{base: f.base, pr: ports.SCMPRObservation{Merged: true, HeadSHA: head, MergeCommitSHA: mergeSHA, SourceBranch: "worker", TargetBranch: "main"}, commit: ports.SCMMergeCommit{Parents: []string{f.base}, OnBranch: true, BaseContained: true}})
	receipt := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: prURL, ApprovedHeadSHA: head, ReviewReceiptID: childReview.ID, MergeMethod: "squash", MergeSHA: mergeSHA}
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "ship root", Ship: &receipt})
	if err != nil {
		t.Fatal(err)
	}
	if last := detail.Evidence[len(detail.Evidence)-1]; last.Ship == nil || last.Ship.Verified || !strings.Contains(strings.Join(last.Blockers, ","), "ship_approval_missing") {
		t.Fatalf("another repository's approval verified a ship: %+v", last)
	}
}

// recordShipBase records the root worktree's base ref, with origin and upstream remotes configured.
func (f *fixture) recordShipBase(ref string) {
	f.t.Helper()
	git(f.t, f.repo, "remote", "add", "origin", "https://github.com/acme/widgets.git")
	git(f.t, f.repo, "remote", "add", "upstream", "https://github.com/upstream/widgets.git")
	if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "worker", BaseSHA: f.base, BaseRef: ref, WorktreePath: f.worktree, State: "active"}); err != nil {
		f.t.Fatal(err)
	}
}

func TestFactoryRunShipReceiptUsesRecordedBaseAfterArchive(t *testing.T) {
	for _, tc := range []struct{ ref, want string }{
		{ref: "upstream/main"},
		{ref: "refs/remotes/upstream/main"},
		{ref: "refs/heads/main"},
		{ref: "HEAD", want: "ship_base_unrecorded"},
	} {
		t.Run(tc.ref, func(t *testing.T) {
			f := setup(t)
			f.recordShipBase(tc.ref)
			project, _, err := f.db.GetProject(f.ctx, "p")
			if err != nil {
				t.Fatal(err)
			}
			project.Kind = domain.ProjectKindWorkspace
			if err := f.db.UpsertWorkspaceProject(f.ctx, project, nil); err != nil {
				t.Fatal(err)
			}
			detail := f.advance(f.create())
			if b := detail.Run.Repositories[0]; b.BaseRef != tc.ref || (tc.want == "" && b.BaseBranch != "main") {
				t.Fatalf("binding did not record the base: %+v", b)
			}
			claim := f.claim()
			detail = f.advance(f.record(detail, claim))
			head := claim.Facts.HeadSHA
			review := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: head, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
			detail, err = f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "review", Review: review})
			if err != nil {
				t.Fatal(err)
			}
			reviewID := detail.Evidence[len(detail.Evidence)-1].ID
			prURL := f.seedShipPR()
			// Archive on merge removes the worker's worktree rows before the ship is recorded.
			if err := f.db.DeleteSessionWorktrees(f.ctx, f.session.ID); err != nil {
				t.Fatal(err)
			}
			mergeSHA := strings.Repeat("5", 40)
			f.svc.SetShipReader(&shipReader{base: f.base, pr: ports.SCMPRObservation{Merged: true, HeadSHA: head, MergeCommitSHA: mergeSHA, SourceBranch: "worker", TargetBranch: "main"}, commit: ports.SCMMergeCommit{Parents: []string{f.base}, OnBranch: true, BaseContained: true}})
			receipt := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: prURL, ApprovedHeadSHA: head, ReviewReceiptID: reviewID, MergeMethod: "squash", MergeSHA: mergeSHA}
			detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "ship", Ship: &receipt})
			if err != nil {
				t.Fatal(err)
			}
			last := detail.Evidence[len(detail.Evidence)-1]
			if tc.want == "" && (last.Ship == nil || !last.Ship.Verified || len(last.Blockers) != 0) {
				t.Fatalf("ship after archive not verified: %+v %v", last.Ship, last.Blockers)
			}
			if tc.want != "" && (last.Ship == nil || last.Ship.Verified || strings.Join(last.Blockers, ",") != domain.RootWorkspaceRepoName+":"+tc.want) {
				t.Fatalf("want held %q: %+v %v", tc.want, last.Ship, last.Blockers)
			}
		})
	}
}

func TestFactoryRunShipReceiptVerifiesMergeIndependently(t *testing.T) {
	f := setup(t)
	f.recordShipBase("origin/main")
	detail := f.advance(f.create())
	claim := f.claim()
	head := claim.Facts.HeadSHA
	detail = f.record(detail, claim)
	detail = f.advance(detail)
	review := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: head, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "review receipt", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	reviewID, originalReviewID := "", ""
	for _, e := range detail.Evidence {
		if e.Kind == "review" {
			if originalReviewID == "" {
				originalReviewID = e.ID
			}
			reviewID = e.ID
		}
	}
	prURL := f.seedShipPR()
	squashSHA, mergeSHA := strings.Repeat("5", 40), strings.Repeat("6", 40)
	branch := detail.Run.Repositories[0].Branch
	squashed := shipReader{pr: ports.SCMPRObservation{Merged: true, HeadSHA: head, MergeCommitSHA: squashSHA, SourceBranch: branch, TargetBranch: "main"}, base: f.base, commit: ports.SCMMergeCommit{Parents: []string{f.base}, Tree: "tree-approved", HeadTree: "tree-approved", OnBranch: true, BaseContained: true}}
	base := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: prURL, ApprovedHeadSHA: head, ReviewReceiptID: reviewID, MergeMethod: "squash", MergeSHA: squashSHA, Verified: true}
	cases := []struct {
		name   string
		reader func(*shipReader)
		ship   func(*domain.RunShipReceipt)
		want   string
		signal func(domain.RunShipObservation) bool
	}{
		{name: "unsupported provider", want: "ship_pr_unavailable"},
		{name: "squash", signal: func(o domain.RunShipObservation) bool {
			return o.TreeEqual && !o.ApprovedHeadParent && o.BaseBranch == "main" && o.BaseContained
		}},
		{name: "original review event", ship: func(s *domain.RunShipReceipt) { s.ReviewReceiptID = originalReviewID }},
		{name: "squash with moved base", reader: func(r *shipReader) { r.commit.Tree = "tree-with-main" }, signal: func(o domain.RunShipObservation) bool { return !o.TreeEqual }},
		{name: "merge", reader: func(r *shipReader) {
			r.pr.MergeCommitSHA, r.commit.Parents, r.commit.Tree = mergeSHA, []string{f.base, head}, "tree-with-main"
		}, ship: func(s *domain.RunShipReceipt) { s.MergeMethod, s.MergeSHA = "merge", mergeSHA }, signal: func(o domain.RunShipObservation) bool { return !o.TreeEqual && o.ApprovedHeadParent }},
		{name: "merge without approved head parent", reader: func(r *shipReader) {
			r.pr.MergeCommitSHA, r.commit.Parents = mergeSHA, []string{f.base, strings.Repeat("8", 40)}
		}, ship: func(s *domain.RunShipReceipt) { s.MergeMethod, s.MergeSHA = "merge", mergeSHA }, signal: func(o domain.RunShipObservation) bool { return !o.ApprovedHeadParent }},
		{name: "branch mismatch", reader: func(r *shipReader) { r.pr.SourceBranch = "someone/else" }, want: "ship_branch_mismatch"},
		{name: "head moved", reader: func(r *shipReader) { r.pr.HeadSHA = strings.Repeat("7", 40) }, want: "ship_head_moved"},
		{name: "no approval", ship: func(s *domain.RunShipReceipt) { s.ReviewReceiptID = "runev_missing" }, want: "ship_approval_missing"},
		{name: "method mismatch", ship: func(s *domain.RunShipReceipt) { s.MergeMethod = "merge" }, want: "ship_merge_method_mismatch"},
		{name: "not merged", reader: func(r *shipReader) {
			r.pr = ports.SCMPRObservation{HeadSHA: head, SourceBranch: branch, TargetBranch: "main"}
		}, want: "ship_not_merged"},
		{name: "off target", reader: func(r *shipReader) { r.commit.OnBranch = false }, want: "ship_merge_not_on_target"},
		{name: "target mismatch", reader: func(r *shipReader) { r.pr.TargetBranch = "release" }, want: "ship_target_mismatch"},
		{name: "base not ancestor", reader: func(r *shipReader) { r.commit.BaseContained = false }, want: "ship_base_not_ancestor"},
		{name: "merge sha mismatch", ship: func(s *domain.RunShipReceipt) { s.MergeSHA = mergeSHA }, want: "ship_merge_sha_mismatch"},
		{name: "merge commit error", reader: func(r *shipReader) { r.commitErr = errors.New("boom") }, want: "ship_pr_unavailable"},
		{name: "fetch error", reader: func(r *shipReader) { r.fetchErr = errors.New("boom") }, want: "ship_pr_unavailable"},
		{name: "not fetched", reader: func(r *shipReader) { r.notFetched = true }, want: "ship_pr_unavailable"},
		{name: "unknown pull request", ship: func(s *domain.RunShipReceipt) { s.PRURL = "https://github.com/acme/widgets/pull/8" }, want: "ship_pr_unavailable"},
	}
	verified := map[string]bool{}
	for _, tc := range cases {
		reader, receipt := squashed, base
		if tc.reader != nil {
			tc.reader(&reader)
		}
		if tc.ship != nil {
			tc.ship(&receipt)
		}
		if tc.name != "unsupported provider" {
			f.svc.SetShipReader(&reader)
		}
		before := detail.Run.Version
		detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: before, Actor: "human", Decision: tc.name, Ship: &receipt})
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		ship := detail.Evidence[len(detail.Evidence)-1]
		if detail.Run.Version != before+1 || detail.Run.Stage != "review" || ship.Kind != "ship" || ship.Ship == nil || ship.Confirmed {
			t.Fatalf("%s: ship changed run beyond one appended event: %+v %+v", tc.name, detail.Run, ship)
		}
		if tc.want == "" && (!ship.Ship.Verified || len(ship.Blockers) != 0 || ship.Ship.Observed == nil || ship.Ship.Observed.HeadSHA != head) {
			t.Fatalf("%s: matching ship not verified without confirmation: %+v %v", tc.name, ship.Ship, ship.Blockers)
		}
		if tc.signal != nil && !tc.signal(*ship.Ship.Observed) {
			t.Fatalf("%s: signals not recorded: %+v", tc.name, ship.Ship.Observed)
		}
		if tc.want != "" && (ship.Ship.Verified || !strings.Contains(strings.Join(ship.Blockers, ","), tc.want)) {
			t.Fatalf("%s: want held %q; got verified=%v %v", tc.name, tc.want, ship.Ship.Verified, ship.Blockers)
		}
		verified[tc.name] = tc.want == ""
	}
	// A recorded but never confirmed approval must not verify a ship.
	review.Round = 2
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "unconfirmed review", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	unconfirmed := detail.Evidence[len(detail.Evidence)-1]
	if unconfirmed.Kind != "review" || unconfirmed.Confirmed {
		t.Fatalf("review unexpectedly confirmed: %+v", unconfirmed)
	}
	f.svc.SetShipReader(&squashed)
	receipt := base
	receipt.ReviewReceiptID = unconfirmed.ID
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "unconfirmed approval", Ship: &receipt})
	if err != nil {
		t.Fatal(err)
	}
	if last := detail.Evidence[len(detail.Evidence)-1]; last.Ship == nil || last.Ship.Verified || strings.Join(last.Blockers, ",") != domain.RootWorkspaceRepoName+":ship_approval_unconfirmed" {
		t.Fatalf("unconfirmed approval verified a ship: %+v %v", last.Ship, last.Blockers)
	}
	verified["unconfirmed approval"] = false
	review.Verdict, review.Round, review.Findings = "changes_requested", 3, []domain.RunFinding{{ID: "F1", Severity: "P2"}}
	detail, err = f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "later review", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	receipt = base
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "stale approval", Ship: &receipt})
	if err != nil {
		t.Fatal(err)
	}
	if last := detail.Evidence[len(detail.Evidence)-1]; last.Ship == nil || last.Ship.Verified || !strings.Contains(strings.Join(last.Blockers, ","), "ship_approval_stale") {
		t.Fatalf("superseded approval verified: %+v", last)
	}
	for _, e := range detail.Evidence {
		if e.Kind == "ship" && e.Decision != "stale approval" && e.Ship.Verified != verified[e.Decision] {
			t.Fatalf("later receipt rewrote %q", e.Decision)
		}
	}
	receipt.MergeMethod = "rebase"
	if _, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "rebase", Ship: &receipt}); err == nil {
		t.Fatal("unsupported merge method admitted")
	}
	receipt.MergeMethod = "squash"
	if _, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "two receipts", Ship: &receipt, Completion: f.claim()}); err == nil {
		t.Fatal("two receipts admitted")
	}
	run := detail.Run
	for run.Version < 511 {
		run.Version++
		if err := f.db.SaveFactoryRun(f.ctx, run, domain.RunEvidence{ID: fmt.Sprintf("runev_fill_%d", run.Version), RunID: run.ID, Version: run.Version, Kind: "hold", Actor: "human", Decision: "fill", Stage: run.Stage, RecordedAt: time.Now().UTC(), Blockers: []string{}, Observed: []domain.RunRepoFacts{}}, false); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.svc.Record(f.ctx, run.ID, factoryrun.RecordInput{ExpectedVersion: run.Version, Actor: "human", Decision: "over limit", Ship: &receipt}); err == nil {
		t.Fatal("ship admitted past the evidence bound")
	}
}

// shipRoot records a confirmed approval and a verified squash ship of the root repository.
func (f *fixture) shipRoot(detail domain.RunDetail, mergeSHA string) (domain.RunDetail, domain.RunEvidence) {
	f.t.Helper()
	claim := f.claim()
	detail = f.advance(f.record(detail, claim))
	head := claim.Facts.HeadSHA
	review := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: head, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "review", Review: review})
	if err != nil {
		f.t.Fatal(err)
	}
	reviewID := detail.Evidence[len(detail.Evidence)-1].ID
	f.svc.SetShipReader(&shipReader{base: f.base, pr: ports.SCMPRObservation{Merged: true, HeadSHA: head, MergeCommitSHA: mergeSHA, SourceBranch: "worker", TargetBranch: "main"}, commit: ports.SCMMergeCommit{Parents: []string{f.base}, OnBranch: true, BaseContained: true}})
	receipt := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: f.seedShipPR(), ApprovedHeadSHA: head, ReviewReceiptID: reviewID, MergeMethod: "squash", MergeSHA: mergeSHA}
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "ship", Ship: &receipt})
	if err != nil {
		f.t.Fatal(err)
	}
	return detail, detail.Evidence[len(detail.Evidence)-1]
}

type failingRemotes struct {
	runrepo.Reader
	fail bool
}

func (r *failingRemotes) Remotes(ctx context.Context, repoPath string) ([]string, error) {
	if r.fail {
		return nil, errors.New("remotes unavailable")
	}
	return r.Reader.Remotes(ctx, repoPath)
}

func TestFactoryRunUnreadableRemotesLeaveBaseUnresolvedUntilShip(t *testing.T) {
	f := setup(t)
	f.recordShipBase("upstream/main")
	reader := &failingRemotes{fail: true}
	f.svc = factoryrun.New(f.db, reader, f.dir)
	detail := f.advance(f.create())
	if b := detail.Run.Repositories[0]; b.BaseRef != "upstream/main" || b.BaseBranch != "" {
		t.Fatalf("unresolved remote ref recorded as a branch: %+v", b)
	}
	mergeSHA := strings.Repeat("5", 40)
	detail, ship := f.shipRoot(detail, mergeSHA)
	if ship.Ship == nil || ship.Ship.Verified || strings.Join(ship.Blockers, ",") != domain.RootWorkspaceRepoName+":ship_base_unrecorded" {
		t.Fatalf("want ship_base_unrecorded while remotes are unreadable: %+v %v", ship.Ship, ship.Blockers)
	}
	reader.fail = false
	receipt := *ship.Ship
	detail, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "ship retry", Ship: &receipt})
	if err != nil {
		t.Fatal(err)
	}
	if last := detail.Evidence[len(detail.Evidence)-1]; last.Ship == nil || !last.Ship.Verified || len(last.Blockers) != 0 || last.Ship.Observed.BaseBranch != "main" {
		t.Fatalf("ship retry did not re-resolve the base: %+v %v", last.Ship, last.Blockers)
	}
}

func TestFactoryRunBuildAndInstallReceiptsVerifyIndependently(t *testing.T) {
	f := setup(t)
	f.recordShipBase("origin/main")
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir, factoryrun.WithRunningVersion("0.16.1-noetaxis.f7d3481"))
	artifacts := sessionartifacts.Dir(f.dir, f.session.ID)
	if err := os.MkdirAll(filepath.Join(artifacts, "build"), 0700); err != nil {
		t.Fatal(err)
	}
	// Larger than the source artifact limit, as installer images are.
	image := make([]byte, 33<<20)
	image[0] = 1
	if err := os.WriteFile(filepath.Join(artifacts, "build", "app.dmg"), image, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(image)
	digest := hex.EncodeToString(sum[:])
	outside := filepath.Join(t.TempDir(), "app.dmg")
	if err := os.WriteFile(outside, image, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(artifacts, "build", "link.dmg")); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := f.db.UpsertProject(f.ctx, domain.ProjectRecord{ID: "q", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	foreign, err := f.db.CreateSession(f.ctx, domain.SessionRecord{Mode: domain.SessionModeTUI, ProjectID: "q", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(sessionartifacts.Dir(f.dir, foreign.ID), "build"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionartifacts.Dir(f.dir, foreign.ID), "build", "app.dmg"), image, 0600); err != nil {
		t.Fatal(err)
	}
	mergeSHA := strings.Repeat("5", 40)
	build := domain.RunBuildReceipt{RepoName: domain.RootWorkspaceRepoName, SessionID: f.session.ID, MergeSHA: mergeSHA, Version: "0.16.1-noetaxis.f7d3481", Artifacts: []domain.RunBuildArtifact{{Path: "build/app.dmg", Digest: digest}}, Signing: "adhoc", Readiness: domain.RunBuildReadiness{Command: "npm test", Passed: 10, Failed: 1, InheritedFailures: []string{"flaky inherited test"}}}
	record := func(detail domain.RunDetail, in factoryrun.RecordInput) (domain.RunDetail, domain.RunEvidence) {
		t.Helper()
		before := detail.Run.Version
		in.ExpectedVersion, in.Actor = before, "human"
		detail, err := f.svc.Record(f.ctx, detail.Run.ID, in)
		if err != nil {
			t.Fatalf("%s: %v", in.Decision, err)
		}
		last := detail.Evidence[len(detail.Evidence)-1]
		if detail.Run.Version != before+1 || last.Confirmed {
			t.Fatalf("%s: receipt changed run beyond one appended event: %+v", in.Decision, last)
		}
		return detail, last
	}
	held := func(e domain.RunEvidence, verified bool, want string) {
		t.Helper()
		got := strings.Join(e.Blockers, ",")
		if verified != (want == "") || (want == "" && got != "") || (want != "" && !strings.Contains(got, domain.RootWorkspaceRepoName+":"+want)) {
			t.Fatalf("%s: want %q, got verified=%v %q", e.Decision, want, verified, got)
		}
	}

	detail := f.advance(f.create())
	b := build
	detail, early := record(detail, factoryrun.RecordInput{Decision: "build before ship", Build: &b})
	held(early, early.Build.Verified, "build_source_unverified")
	detail, ship := f.shipRoot(detail, mergeSHA)
	if !ship.Ship.Verified {
		t.Fatalf("ship not verified: %v", ship.Blockers)
	}

	cases := []struct {
		name  string
		build func(*domain.RunBuildReceipt)
		want  string
	}{
		{name: "verified build"},
		{name: "hash mismatch", build: func(r *domain.RunBuildReceipt) { r.Artifacts[0].Digest = strings.Repeat("0", 64) }, want: "build_artifact_digest_mismatch"},
		{name: "source mismatch", build: func(r *domain.RunBuildReceipt) { r.MergeSHA = strings.Repeat("6", 40) }, want: "build_source_mismatch"},
		{name: "missing artifact", build: func(r *domain.RunBuildReceipt) { r.Artifacts[0].Path = "build/missing.dmg" }, want: "build_artifact_unavailable"},
		{name: "unknown build session", build: func(r *domain.RunBuildReceipt) { r.SessionID = "missing" }, want: "build_session_unknown"},
		{name: "build session of another project", build: func(r *domain.RunBuildReceipt) { r.SessionID = foreign.ID }, want: "build_session_unknown"},
		{name: "symlinked artifact", build: func(r *domain.RunBuildReceipt) { r.Artifacts[0].Path = "build/link.dmg" }, want: "build_artifact_unavailable"},
		{name: "unnamed failures", build: func(r *domain.RunBuildReceipt) { r.Readiness.Failed = 2 }, want: "build_failures_unnamed"},
		{name: "no readiness tests", build: func(r *domain.RunBuildReceipt) {
			r.Readiness = domain.RunBuildReadiness{Command: "npm test", InheritedFailures: []string{}}
		}, want: "build_readiness_empty"},
		{name: "unstamped development version", build: func(r *domain.RunBuildReceipt) { r.Version = "0.16.2" }},
	}
	builds := map[string]domain.RunEvidence{}
	for _, tc := range cases {
		b := build
		b.Artifacts = append([]domain.RunBuildArtifact{}, build.Artifacts...)
		if tc.build != nil {
			tc.build(&b)
		}
		var e domain.RunEvidence
		detail, e = record(detail, factoryrun.RecordInput{Decision: tc.name, Build: &b})
		held(e, e.Build.Verified, tc.want)
		if tc.want == "" && (e.Build.Observed.ShipReceiptID != ship.ID || e.Build.Observed.Artifacts[0].Digest != digest || e.Build.Observed.Artifacts[0].Size != int64(len(image))) {
			t.Fatalf("build observation incomplete: %+v", e.Build.Observed)
		}
		builds[tc.name] = e
	}
	b = build
	b.Version = "0.16.2-noetaxis.5555555"
	detail, newer := record(detail, factoryrun.RecordInput{Decision: "newer build", Build: &b})
	held(newer, newer.Build.Verified, "")

	installs := []struct {
		name, build, version, want string
	}{
		{name: "installed", build: builds["verified build"].ID, version: build.Version},
		{name: "install of a held build", build: builds["hash mismatch"].ID, version: build.Version, want: "install_build_unverified"},
		{name: "install referencing a ship receipt", build: ship.ID, version: build.Version, want: "install_build_unverified"},
		{name: "install version differs from build", build: builds["verified build"].ID, version: "0.16.2-noetaxis.5555555", want: "install_version_mismatch"},
		{name: "full ao version line", build: builds["verified build"].ID, version: "0.16.1-noetaxis.f7d3481 commit f7d34816e783 built 2026-12-20T10:00:00Z", want: "install_version_mismatch"},
		{name: "running app reports another version", build: newer.ID, version: "0.16.2-noetaxis.5555555", want: "install_running_version_mismatch"},
	}
	for _, tc := range installs {
		var e domain.RunEvidence
		detail, e = record(detail, factoryrun.RecordInput{Decision: tc.name, Install: &domain.RunInstallReceipt{RepoName: domain.RootWorkspaceRepoName, BuildReceiptID: tc.build, Version: tc.version}})
		held(e, e.Install.Verified, tc.want)
		if e.Install.Observed.RunningVersion != "0.16.1-noetaxis.f7d3481" {
			t.Fatalf("running version not observed: %+v", e.Install.Observed)
		}
	}
	// A bare daemon reports no version; a development desktop reports the unstamped package version.
	for _, running := range []string{"", "0.16.2"} {
		f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir, factoryrun.WithRunningVersion(running))
		var e domain.RunEvidence
		detail, e = record(detail, factoryrun.RecordInput{Decision: "development daemon " + running, Install: &domain.RunInstallReceipt{RepoName: domain.RootWorkspaceRepoName, BuildReceiptID: builds["unstamped development version"].ID, Version: "0.16.2"}})
		held(e, e.Install.Verified, "install_running_version_unavailable")
	}

	run := detail.Run
	run.Version++
	heldShip := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: ship.Ship.PRURL, ApprovedHeadSHA: ship.Ship.ApprovedHeadSHA, ReviewReceiptID: ship.Ship.ReviewReceiptID, MergeMethod: "squash", MergeSHA: mergeSHA}
	if err := f.db.SaveFactoryRun(f.ctx, run, domain.RunEvidence{ID: "runev_held_ship", RunID: run.ID, Version: run.Version, Kind: "ship", Actor: "human", Decision: "held ship", Stage: run.Stage, RecordedAt: time.Now().UTC(), Blockers: []string{domain.RootWorkspaceRepoName + ":ship_not_merged"}, Observed: []domain.RunRepoFacts{}, Ship: &heldShip}, false); err != nil {
		t.Fatal(err)
	}
	detail.Run = run
	b = build
	detail, afterHeld := record(detail, factoryrun.RecordInput{Decision: "build after a held ship", Build: &b})
	held(afterHeld, afterHeld.Build.Verified, "build_source_unverified")

	for name, mutate := range map[string]func(*domain.RunBuildReceipt){
		"signing":       func(r *domain.RunBuildReceipt) { r.Signing = "unsigned" },
		"digest":        func(r *domain.RunBuildReceipt) { r.Artifacts[0].Digest = "not-a-digest" },
		"escaping path": func(r *domain.RunBuildReceipt) { r.Artifacts[0].Path = "../app.dmg" },
		"no artifacts":  func(r *domain.RunBuildReceipt) { r.Artifacts = nil },
		"duplicate inherited failures": func(r *domain.RunBuildReceipt) {
			r.Readiness.Failed, r.Readiness.InheritedFailures = 2, []string{"flaky", "flaky"}
		},
		"merge sha": func(r *domain.RunBuildReceipt) { r.MergeSHA = "abc" },
	} {
		b := build
		b.Artifacts = append([]domain.RunBuildArtifact{}, build.Artifacts...)
		mutate(&b)
		if _, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: name, Build: &b}); err == nil {
			t.Fatalf("invalid build admitted: %s", name)
		}
	}
	if _, err := f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "no build id", Install: &domain.RunInstallReceipt{RepoName: domain.RootWorkspaceRepoName, Version: build.Version}}); err == nil {
		t.Fatal("install without a build receipt admitted")
	}
	current, err := f.db.CurrentRunEvidence(f.ctx, detail.Run.ID, detail.Run.Version)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, e := range current {
		kinds[e.Kind] = true
	}
	if !kinds["build"] || !kinds["install"] || !kinds["ship"] {
		t.Fatalf("current evidence projection lost receipt kinds: %v", kinds)
	}
}

func TestFactoryRunInstallRejectsAnotherRepositorysBuild(t *testing.T) {
	f := setup(t)
	f.addChildRepository()
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir, factoryrun.WithRunningVersion("0.16.1-noetaxis.f7d3481"))
	detail := f.create()
	run := detail.Run
	run.Version++
	rootBuild := domain.RunBuildReceipt{RepoName: domain.RootWorkspaceRepoName, SessionID: f.session.ID, MergeSHA: strings.Repeat("5", 40), Version: "0.16.1-noetaxis.f7d3481", Artifacts: []domain.RunBuildArtifact{}, Signing: "adhoc", Readiness: domain.RunBuildReadiness{Command: "npm test", Passed: 1, InheritedFailures: []string{}}, Verified: true}
	if err := f.db.SaveFactoryRun(f.ctx, run, domain.RunEvidence{ID: "runev_root_build", RunID: run.ID, Version: run.Version, Kind: "build", Actor: "human", Decision: "root build", Stage: run.Stage, RecordedAt: time.Now().UTC(), Blockers: []string{}, Observed: []domain.RunRepoFacts{}, Build: &rootBuild}, false); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ repo, want string }{{repo: "child", want: "child:install_build_unverified"}, {repo: domain.RootWorkspaceRepoName}} {
		detail, err := f.svc.Record(f.ctx, run.ID, factoryrun.RecordInput{ExpectedVersion: run.Version, Actor: "human", Decision: "install " + tc.repo, Install: &domain.RunInstallReceipt{RepoName: tc.repo, BuildReceiptID: "runev_root_build", Version: "0.16.1-noetaxis.f7d3481"}})
		if err != nil {
			t.Fatal(err)
		}
		last := detail.Evidence[len(detail.Evidence)-1]
		if got := strings.Join(last.Blockers, ","); last.Install.Verified != (tc.want == "") || got != tc.want {
			t.Fatalf("install of %s: verified=%v blockers %q, want %q", tc.repo, last.Install.Verified, got, tc.want)
		}
		run = detail.Run
	}
}
