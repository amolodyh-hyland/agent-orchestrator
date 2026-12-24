package github

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestHeadChecks_ReadsSuitesStatusesAndWhenChecksCouldStart(t *testing.T) {
	f := newFakeGH(t)
	pushed := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	f.on(http.MethodGet, "/repos/octocat/hello/commits/"+stackHead+"/check-suites", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"total_count": 4, "check_suites": []map[string]any{
			// Apps installed on the repository that never run here.
			{"status": "queued", "conclusion": nil, "latest_check_runs_count": 0, "created_at": pushed.Add(time.Second)},
			{"status": "queued", "conclusion": nil, "latest_check_runs_count": 0, "created_at": pushed},
			// A workflow that matched nothing.
			{"status": "completed", "conclusion": "skipped", "latest_check_runs_count": 0, "created_at": pushed.Add(2 * time.Second)},
			// A run waiting for a maintainer's approval checks nothing yet, but will.
			{"status": "completed", "conclusion": "action_required", "latest_check_runs_count": 0, "created_at": pushed.Add(3 * time.Second)},
		}})
	})
	f.on(http.MethodGet, "/repos/octocat/hello/commits/"+stackHead+"/status", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"state": "pending", "total_count": 0, "statuses": []any{}})
	})
	got, err := newProviderForTest(t, f).HeadChecks(ctx(), stackRepo, stackHead)
	if err != nil {
		t.Fatal(err)
	}
	if got.Suites != 4 || got.Started != 1 || got.Statuses != 0 || !got.Since.Equal(pushed) {
		t.Fatalf("got = %#v", got)
	}
}

// With no suites at all, the commit's own date is the earliest checks could start.
func TestHeadChecks_UsesTheCommitDateWithoutSuites(t *testing.T) {
	f := newFakeGH(t)
	committed := time.Date(2026, 11, 12, 8, 0, 0, 0, time.UTC)
	f.on(http.MethodGet, "/repos/octocat/hello/commits/"+stackHead+"/check-suites", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"total_count": 0, "check_suites": []any{}})
	})
	f.on(http.MethodGet, "/repos/octocat/hello/commits/"+stackHead+"/status", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"state": "success", "total_count": 1})
	})
	f.on(http.MethodGet, "/repos/octocat/hello/commits/"+stackHead, func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"commit": map[string]any{"committer": map[string]any{"date": committed}}})
	})
	got, err := newProviderForTest(t, f).HeadChecks(ctx(), stackRepo, stackHead)
	if err != nil {
		t.Fatal(err)
	}
	if got.Suites != 0 || got.Started != 0 || got.Statuses != 1 || !got.Since.Equal(committed) {
		t.Fatalf("got = %#v", got)
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := (&Provider{}).CommitChecksGuard(context.Background(), ports.SCMRepo{}, "", "")
	for _, sentinel := range []error{ErrNotFound, ErrAuthFailed, ErrRateLimited, ErrNoToken} {
		errorstest.RequireStackless(t, sentinel)
	}
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("not-found sentinel lost: %v", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/scm/github")
}

func TestMergeCommit_ReadsParentsAndBranchContainment(t *testing.T) {
	approved, base := strings.Repeat("b", 40), strings.Repeat("c", 40)
	for _, tc := range []struct {
		behind int
		want   bool
	}{{0, true}, {3, false}} {
		f := newFakeGH(t)
		f.on(http.MethodGet, "/repos/octocat/hello/git/commits/"+stackHead, func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"tree": map[string]any{"sha": "t-merge"}, "parents": []map[string]any{{"sha": "p1"}, {"sha": "p2"}}})
		})
		f.on(http.MethodGet, "/repos/octocat/hello/git/commits/"+approved, func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"tree": map[string]any{"sha": "t-head"}, "parents": []map[string]any{{"sha": "p0"}}})
		})
		f.on(http.MethodGet, "/repos/octocat/hello/compare/"+stackHead+"...release/2", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ahead", "behind_by": tc.behind})
		})
		f.on(http.MethodGet, "/repos/octocat/hello/compare/"+base+"..."+stackHead, func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ahead", "behind_by": tc.behind})
		})
		got, err := newProviderForTest(t, f).MergeCommit(ctx(), stackRepo, ports.SCMMergeCommitQuery{Branch: "release/2", SHA: stackHead, HeadSHA: approved, BaseSHA: base})
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Parents) != 2 || got.Parents[0] != "p1" || got.Parents[1] != "p2" || got.Tree != "t-merge" || got.HeadTree != "t-head" || got.OnBranch != tc.want || got.BaseContained != tc.want {
			t.Fatalf("behind %d: got = %#v", tc.behind, got)
		}
	}
}
