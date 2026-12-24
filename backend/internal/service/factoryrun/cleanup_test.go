package factoryrun_test

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runrepo"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/factoryrun"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// manage moves the worker worktree under the daemon's managed worktree root.
func (f *fixture) manage() {
	f.t.Helper()
	target := filepath.Join(f.dir, "worktrees", "p", "owned")
	if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		f.t.Fatal(err)
	}
	git(f.t, f.repo, "worktree", "move", f.worktree, target)
	f.worktree = target
	f.session.Metadata.WorkspacePath = target
	if err := f.db.UpdateSession(f.ctx, f.session); err != nil {
		f.t.Fatal(err)
	}
	if err := f.db.UpsertSessionWorktree(f.ctx, domain.SessionWorktreeRecord{SessionID: f.session.ID, RepoName: domain.RootWorkspaceRepoName, Branch: "worker", BaseSHA: f.base, WorktreePath: target, State: "active"}); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) inventory() map[string]domain.RunCleanupItem {
	f.t.Helper()
	inventory, err := f.svc.Cleanup(f.ctx, "run-1")
	if err != nil {
		f.t.Fatal(err)
	}
	out := map[string]domain.RunCleanupItem{}
	for _, item := range inventory.Items {
		out[item.Kind+" "+item.Target] = item
	}
	return out
}

// resolved is how the run binding records a worktree path.
func resolved(t *testing.T, path string) string {
	t.Helper()
	out, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func wantItem(t *testing.T, items map[string]domain.RunCleanupItem, key, class, reason string) {
	t.Helper()
	item, ok := items[key]
	if !ok || item.Classification != class || item.Reason != reason {
		t.Fatalf("%s: want %s/%s; got %+v (found %v) in %+v", key, class, reason, item, ok, items)
	}
}

// snapshot records every file's metadata under roots, plus the repository's refs and
// worktrees, so a read-only operation can be shown to leave them untouched.
func (f *fixture) snapshot(roots ...string) string {
	f.t.Helper()
	var b strings.Builder
	for _, root := range roots {
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if strings.Contains(d.Name(), ".db") || strings.Contains(d.Name(), "sqlite") {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			fmt.Fprintf(&b, "%s %d %s %d\n", path, info.Size(), info.Mode(), info.ModTime().UnixNano())
			return nil
		})
		if err != nil {
			f.t.Fatal(err)
		}
	}
	b.WriteString(git(f.t, f.repo, "for-each-ref", "--format=%(refname) %(objectname)"))
	b.WriteString(git(f.t, f.repo, "worktree", "list", "--porcelain"))
	return b.String()
}

func TestFactoryRunCleanupClassifiesWithoutWriting(t *testing.T) {
	f := setup(t)
	f.manage()
	f.create()
	now := time.Now().UTC()
	child, err := f.db.CreateSession(f.ctx, domain.SessionRecord{Mode: domain.SessionModeTUI, ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex, ParentSessionID: f.session.ID, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.db.CreateSession(f.ctx, domain.SessionRecord{Mode: domain.SessionModeTUI, ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	before := f.snapshot(f.dir, f.repo, f.worktree)
	first, err := f.svc.Cleanup(f.ctx, "run-1")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.svc.Cleanup(f.ctx, "run-1")
	if err != nil || !reflect.DeepEqual(first, second) {
		t.Fatalf("inventory not repeatable: %v", err)
	}
	if after := f.snapshot(f.dir, f.repo, f.worktree); after != before {
		t.Fatalf("cleanup inventory wrote:\nbefore %s\nafter %s", before, after)
	}
	items := f.inventory()
	wantItem(t, items, "worktree "+resolved(t, f.worktree), "ao-owned+active", "worktree_in_use")
	wantItem(t, items, "local_branch refs/heads/worker", "ao-owned+active", "not_shipped")
	wantItem(t, items, "session "+string(f.session.ID), "ao-owned+active", "session_live")
	wantItem(t, items, "session "+string(child.ID), "ao-owned+active", "session_live")
	if _, ok := items["session "+string(other.ID)]; ok || len(items) != 4 {
		t.Fatalf("inventory reached beyond the run: %+v", items)
	}

	f.session.IsTerminated = true
	if err := f.db.UpdateSession(f.ctx, f.session); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.worktree, "scratch.txt"), []byte("unsaved"), 0600); err != nil {
		t.Fatal(err)
	}
	items = f.inventory()
	wantItem(t, items, "worktree "+resolved(t, f.worktree), "ao-owned+active", "uncommitted_changes")
	wantItem(t, items, "session "+string(f.session.ID), "ao-owned+expired", "session_terminated")
	if err := os.Remove(filepath.Join(f.worktree, "scratch.txt")); err != nil {
		t.Fatal(err)
	}
	wantItem(t, f.inventory(), "worktree "+resolved(t, f.worktree), "ao-owned+expired", "no_live_session")
}

func TestFactoryRunCleanupNeverOffersUnmanagedItems(t *testing.T) {
	f := setup(t)
	f.create()
	f.session.IsTerminated = true
	if err := f.db.UpdateSession(f.ctx, f.session); err != nil {
		t.Fatal(err)
	}
	items := f.inventory()
	wantItem(t, items, "worktree "+resolved(t, f.worktree), "not-ao-owned", "outside_managed_worktrees")
	wantItem(t, items, "local_branch refs/heads/worker", "not-ao-owned", "outside_managed_worktrees")
	if _, err := f.svc.Cleanup(f.ctx, "run-missing"); err == nil {
		t.Fatal("unknown run listed")
	}
}

func TestFactoryRunCleanupOffersBranchesOnlyAtTheVerifiedShip(t *testing.T) {
	f := setup(t)
	f.manage()
	f.recordShipBase("origin/main")
	detail := f.advance(f.create())
	claim := f.claim()
	head := claim.Facts.HeadSHA
	detail = f.advance(f.record(detail, claim))
	review := &domain.RunReviewReceipt{RepoName: claim.RepoName, ReviewerID: "reviewer", Independent: true, ReadOnly: true, SHA: head, BeforeFingerprint: claim.Facts.Fingerprint, AfterFingerprint: claim.Facts.Fingerprint, Verdict: "approved", Round: 1, Artifact: f.artifact}
	detail, err := f.recordInput(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "review", Review: review})
	if err != nil {
		t.Fatal(err)
	}
	reviewID := detail.Evidence[len(detail.Evidence)-1].ID
	prURL := f.seedShipPR()
	mergeSHA := strings.Repeat("5", 40)
	f.svc.SetShipReader(&shipReader{base: f.base, pr: ports.SCMPRObservation{Merged: true, HeadSHA: head, MergeCommitSHA: mergeSHA, SourceBranch: "worker", TargetBranch: "main"}, commit: ports.SCMMergeCommit{Parents: []string{f.base}, OnBranch: true, BaseContained: true}})
	receipt := domain.RunShipReceipt{RepoName: domain.RootWorkspaceRepoName, PRURL: prURL, ApprovedHeadSHA: head, ReviewReceiptID: reviewID, MergeMethod: "squash", MergeSHA: mergeSHA}
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "ship", Ship: &receipt})
	if err != nil || !detail.Evidence[len(detail.Evidence)-1].Ship.Verified {
		t.Fatalf("ship not verified: %v", err)
	}
	git(t, f.repo, "update-ref", "refs/remotes/origin/worker", head)
	git(t, f.repo, "update-ref", "refs/remotes/upstream/worker", f.base)
	git(t, f.repo, "update-ref", "refs/remotes/stale/worker", head)
	items := f.inventory()
	wantItem(t, items, "local_branch refs/heads/worker", "ao-owned+active", "checked_out")
	wantItem(t, items, "remote_branch refs/remotes/origin/worker", "ao-owned+expired", "merged_at_verified_sha")
	wantItem(t, items, "remote_branch refs/remotes/upstream/worker", "ao-owned+active", "moved_after_ship")
	if _, ok := items["remote_branch refs/remotes/stale/worker"]; ok {
		t.Fatal("listed a ref outside the configured remotes")
	}
	worktree := resolved(t, f.worktree)
	git(t, f.repo, "worktree", "remove", f.worktree)
	items = f.inventory()
	wantItem(t, items, "local_branch refs/heads/worker", "ao-owned+expired", "merged_at_verified_sha")
	if _, ok := items["worktree "+worktree]; ok {
		t.Fatal("listed a removed worktree")
	}
}

func TestFactoryRunCleanupBuildsFollowVerifiedReceipts(t *testing.T) {
	f := setup(t)
	f.recordShipBase("origin/main")
	f.svc = factoryrun.New(f.db, runrepo.Reader{}, f.dir, factoryrun.WithRunningVersion("0.16.4-noetaxis.4444444"))
	detail, ship := f.shipRoot(f.advance(f.create()), strings.Repeat("5", 40))
	if !ship.Ship.Verified {
		t.Fatalf("ship not verified: %v", ship.Blockers)
	}
	now := time.Now().UTC()
	builder, err := f.db.CreateSession(f.ctx, domain.SessionRecord{Mode: domain.SessionModeTUI, ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	artifacts := sessionartifacts.Dir(f.dir, builder.ID)
	record := func(version, folder string, corrupt bool) domain.RunEvidence {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(artifacts, folder), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(artifacts, folder, "app.dmg"), []byte(version), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(version))
		digest := hex.EncodeToString(sum[:])
		if corrupt {
			digest = strings.Repeat("0", 64)
		}
		build := domain.RunBuildReceipt{RepoName: domain.RootWorkspaceRepoName, SessionID: builder.ID, MergeSHA: strings.Repeat("5", 40), Version: version, Artifacts: []domain.RunBuildArtifact{{Path: folder + "/app.dmg", Digest: digest}}, Signing: "adhoc", Readiness: domain.RunBuildReadiness{Command: "npm test", Passed: 1}}
		detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: version, Build: &build})
		if err != nil {
			t.Fatal(err)
		}
		last := detail.Evidence[len(detail.Evidence)-1]
		if last.Build.Verified == corrupt {
			t.Fatalf("%s: verified=%v %v", version, last.Build.Verified, last.Blockers)
		}
		return last
	}
	record("0.16.1-noetaxis.1111111", "build-merged-1111111", false)
	record("0.16.2-noetaxis.2222222", "build-merged-2222222", false)
	record("0.16.3-noetaxis.3333333", "build-merged-3333333", false)
	record("0.16.3-noetaxis.3333333", "build-merged-3333333", false)
	installed := record("0.16.4-noetaxis.4444444", "build-merged-4444444", false)
	record("0.16.5-noetaxis.5555555", "build-merged-5555555", true)
	if err := os.MkdirAll(filepath.Join(artifacts, "build-merged-"+strings.Repeat("6", 40)), 0700); err != nil {
		t.Fatal(err)
	}
	install := domain.RunInstallReceipt{RepoName: domain.RootWorkspaceRepoName, BuildReceiptID: installed.ID, Version: "0.16.4-noetaxis.4444444"}
	detail, err = f.svc.Record(f.ctx, detail.Run.ID, factoryrun.RecordInput{ExpectedVersion: detail.Run.Version, Actor: "human", Decision: "installed", Install: &install})
	if err != nil {
		t.Fatal(err)
	}
	if last := detail.Evidence[len(detail.Evidence)-1]; !last.Install.Verified {
		t.Fatalf("install not verified: %v", last.Blockers)
	}
	items := f.inventory()
	wantItem(t, items, "build_dir "+filepath.Join(artifacts, "build-merged-4444444"), "ao-owned+active", "installed_build")
	wantItem(t, items, "build_dir "+filepath.Join(artifacts, "build-merged-3333333"), "ao-owned+active", "latest_build")
	wantItem(t, items, "build_dir "+filepath.Join(artifacts, "build-merged-2222222"), "ao-owned+active", "latest_build")
	wantItem(t, items, "build_dir "+filepath.Join(artifacts, "build-merged-1111111"), "ao-owned+expired", "older_build")
	builds := 0
	for _, item := range items {
		if item.Kind == "build_dir" {
			builds++
		}
	}
	if builds != 4 {
		t.Fatalf("listed builds without a verified receipt: %+v", items)
	}
}
