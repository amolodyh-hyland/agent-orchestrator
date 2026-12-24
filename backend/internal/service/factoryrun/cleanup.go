package factoryrun

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

const (
	cleanupExpired  = "ao-owned+expired"
	cleanupActive   = "ao-owned+active"
	cleanupNotOwned = "not-ao-owned"
	keptBuilds      = 2
)

var buildDirName = regexp.MustCompile(`^build-merged-[0-9a-f]{40}([0-9a-f]{24})?$`)

type sessionLister interface {
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
}

type branchReader interface {
	Branches(context.Context, string, string) ([]domain.RunBranchRef, error)
}

// Cleanup lists what a run left behind and classifies each item. It reads the store,
// the filesystem and Git refs only; nothing is removed, and removal stays a separate
// human instruction.
func (s *Service) Cleanup(ctx context.Context, id string) (domain.RunCleanupInventory, error) {
	run, err := s.store.GetFactoryRun(ctx, id)
	if err != nil {
		return domain.RunCleanupInventory{}, failure(err)
	}
	lister, ok := s.store.(sessionLister)
	if !ok {
		return domain.RunCleanupInventory{}, errors.New("session listing unavailable")
	}
	sessions, err := lister.ListAllSessions(ctx)
	if err != nil {
		return domain.RunCleanupInventory{}, err
	}
	ships, err := s.verifiedShips(ctx, run)
	if err != nil {
		return domain.RunCleanupInventory{}, err
	}
	c := cleanup{s: s, run: run, managed: roots(filepath.Join(s.dataDir, "worktrees")), inUse: map[string]bool{}, items: []domain.RunCleanupItem{}}
	for _, session := range sessions {
		if session.IsTerminated {
			continue
		}
		rows, err := s.store.ListSessionWorktrees(ctx, session.ID)
		if err != nil {
			return domain.RunCleanupInventory{}, err
		}
		c.markInUse(session.Metadata.WorkspacePath)
		for _, row := range rows {
			c.markInUse(row.WorktreePath)
		}
	}
	owned := c.runSessions(sessions)
	for _, session := range owned {
		reason, class := "session_live", cleanupActive
		if session.IsTerminated {
			reason, class = "session_terminated", cleanupExpired
		}
		c.add(domain.RunCleanupItem{Kind: "session", Target: string(session.ID), Classification: class, Reason: reason})
	}
	if err := c.worktrees(ctx, owned); err != nil {
		return domain.RunCleanupInventory{}, err
	}
	c.branches(ctx, ships)
	c.builds(artifactBuilds{s.dataDir}, owned)
	slices.SortFunc(c.items, func(a, b domain.RunCleanupItem) int {
		return cmp.Or(cmp.Compare(kindOrder(a.Kind), kindOrder(b.Kind)), cmp.Compare(a.RepoName, b.RepoName), cmp.Compare(a.Target, b.Target))
	})
	return domain.RunCleanupInventory{RunID: run.ID, RunVersion: run.Version, Items: c.items}, nil
}

type cleanup struct {
	s       *Service
	run     domain.FactoryRun
	managed []string
	inUse   map[string]bool
	present map[string]bool
	items   []domain.RunCleanupItem
}

func kindOrder(kind string) int {
	return slices.Index([]string{"worktree", "local_branch", "remote_branch", "build_dir", "session"}, kind)
}

func (c *cleanup) add(item domain.RunCleanupItem) { c.items = append(c.items, item) }

// roots names a directory both as recorded and with symlinks resolved, so a
// recorded path matches whichever form it was stored in.
func roots(path string) []string {
	out := []string{filepath.Clean(path)}
	if physical, err := filepath.EvalSymlinks(path); err == nil && physical != out[0] {
		out = append(out, physical)
	}
	return out
}

// physical is the path with symlinks resolved, used to recognise one directory
// recorded in two forms.
func physical(path string) string {
	forms := roots(path)
	return forms[len(forms)-1]
}

func within(parents []string, path string) bool {
	for _, candidate := range roots(path) {
		for _, parent := range parents {
			rel, err := filepath.Rel(parent, candidate)
			if err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && filepath.IsLocal(rel) {
				return true
			}
		}
	}
	return false
}

func (c *cleanup) markInUse(path string) {
	if path == "" {
		return
	}
	for _, form := range roots(path) {
		c.inUse[form] = true
	}
}

func (c *cleanup) used(path string) bool {
	return slices.ContainsFunc(roots(path), func(form string) bool { return c.inUse[form] })
}

// runSessions is the run's session and every session started beneath it.
func (c *cleanup) runSessions(all []domain.SessionRecord) []domain.SessionRecord {
	members := map[domain.SessionID]bool{c.run.SessionID: true}
	for grew := true; grew; {
		grew = false
		for _, session := range all {
			if !members[session.ID] && session.ParentSessionID != "" && members[session.ParentSessionID] {
				members[session.ID], grew = true, true
			}
		}
	}
	out := []domain.SessionRecord{}
	for _, session := range all {
		if members[session.ID] {
			out = append(out, session)
		}
	}
	return out
}

type worktreeCandidate struct {
	repoName, repoPath, path, base string
}

func (c *cleanup) worktrees(ctx context.Context, sessions []domain.SessionRecord) error {
	candidates := []worktreeCandidate{}
	for _, binding := range c.run.Repositories {
		candidates = append(candidates, worktreeCandidate{binding.RepoName, binding.RepoPath, binding.WorktreePath, binding.BaseSHA})
	}
	for _, session := range sessions {
		rows, err := c.s.store.ListSessionWorktrees(ctx, session.ID)
		if err != nil {
			return err
		}
		for _, row := range rows {
			candidates = append(candidates, worktreeCandidate{row.RepoName, row.RepoPath, row.WorktreePath, row.BaseSHA})
		}
		if len(rows) == 0 && session.Metadata.WorkspacePath != "" {
			candidates = append(candidates, worktreeCandidate{path: session.Metadata.WorkspacePath, base: session.Metadata.DiffBaseSHA})
		}
	}
	c.present = map[string]bool{}
	seen := map[string]bool{}
	for _, candidate := range candidates {
		path := filepath.Clean(candidate.path)
		if candidate.path == "" || seen[physical(path)] {
			continue
		}
		seen[physical(path)] = true
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			continue
		}
		c.present[physical(path)] = true
		item := domain.RunCleanupItem{Kind: "worktree", RepoName: candidate.repoName, Target: path}
		switch {
		case !within(c.managed, path):
			item.Classification, item.Reason = cleanupNotOwned, "outside_managed_worktrees"
		case c.used(path):
			item.Classification, item.Reason = cleanupActive, "worktree_in_use"
		default:
			item.Classification, item.Reason = cleanupActive, "source_unverified"
			if candidate.repoPath != "" {
				if facts, err := c.s.repos.Inspect(ctx, candidate.repoPath, path, candidate.base); err == nil {
					item.SHA = facts.HeadSHA
					item.Classification, item.Reason = cleanupExpired, "no_live_session"
					if len(facts.Staged)+len(facts.Unstaged)+len(facts.Untracked) > 0 {
						item.Classification, item.Reason = cleanupActive, "uncommitted_changes"
					}
				}
			}
		}
		c.add(item)
	}
	return nil
}

func (s *Service) verifiedShips(ctx context.Context, run domain.FactoryRun) (map[string]domain.RunShipReceipt, error) {
	ships := map[string]domain.RunShipReceipt{}
	for after := int64(-1); after < run.Version; {
		page, err := s.store.PageRunEvidence(ctx, run.ID, after, 100)
		if err != nil {
			return nil, err
		}
		if len(page) == 0 {
			break
		}
		for _, event := range page {
			if event.Kind == "ship" && event.Ship != nil && event.Ship.Verified && event.Ship.Observed != nil {
				ships[event.Ship.RepoName] = *event.Ship
			}
		}
		after = page[len(page)-1].Version
	}
	return ships, nil
}

func (c *cleanup) branches(ctx context.Context, ships map[string]domain.RunShipReceipt) {
	reader, _ := c.s.repos.(branchReader)
	for _, binding := range c.run.Repositories {
		if binding.Branch == "" {
			continue
		}
		if binding.Branch == binding.BaseBranch || !within(c.managed, binding.WorktreePath) {
			c.add(domain.RunCleanupItem{Kind: "local_branch", RepoName: binding.RepoName, Target: "refs/heads/" + binding.Branch, Classification: cleanupNotOwned, Reason: "outside_managed_worktrees"})
			continue
		}
		var refs []domain.RunBranchRef
		var err error
		if reader == nil {
			err = errors.New("branch reader unavailable")
		} else {
			refs, err = reader.Branches(ctx, binding.RepoPath, binding.Branch)
		}
		if err != nil {
			c.add(domain.RunCleanupItem{Kind: "local_branch", RepoName: binding.RepoName, Target: "refs/heads/" + binding.Branch, Classification: cleanupActive, Reason: "refs_unavailable"})
			continue
		}
		ship, shipped := ships[binding.RepoName]
		shipped = shipped && ship.Observed.SourceBranch == binding.Branch
		for _, ref := range refs {
			item := domain.RunCleanupItem{Kind: "remote_branch", RepoName: binding.RepoName, Target: ref.Ref, SHA: ref.SHA, Classification: cleanupActive}
			local := strings.HasPrefix(ref.Ref, "refs/heads/")
			if local {
				item.Kind = "local_branch"
			}
			switch {
			case !shipped:
				item.Reason = "not_shipped"
			case ref.SHA != ship.ApprovedHeadSHA:
				item.Reason = "moved_after_ship"
			case local && c.present[physical(binding.WorktreePath)]:
				item.Reason = "checked_out"
			default:
				item.Classification, item.Reason = cleanupExpired, "merged_at_verified_sha"
			}
			c.add(item)
		}
	}
}

// buildDir is one merged-build directory a run produced.
type buildDir struct {
	path, sha string
	modTime   time.Time
}

// buildSource finds a run's merged-build directories. artifactBuilds scans the
// run sessions' artifact folders until build receipts can name them directly.
type buildSource interface {
	builds(sessions []domain.SessionRecord) []buildDir
}

type artifactBuilds struct{ dataDir string }

func (a artifactBuilds) builds(sessions []domain.SessionRecord) []buildDir {
	found := []buildDir{}
	for _, session := range sessions {
		dir := sessionartifacts.Dir(a.dataDir, session.ID)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !buildDirName.MatchString(entry.Name()) {
				continue
			}
			path := filepath.Join(dir, entry.Name())
			if info, err := os.Lstat(path); err == nil && info.IsDir() {
				found = append(found, buildDir{path, strings.TrimPrefix(entry.Name(), "build-merged-"), info.ModTime()})
			}
		}
	}
	return found
}

// builds keeps the two newest merged-build directories and offers the older ones.
func (c *cleanup) builds(source buildSource, sessions []domain.SessionRecord) {
	found := source.builds(sessions)
	slices.SortFunc(found, func(a, b buildDir) int {
		return cmp.Or(b.modTime.Compare(a.modTime), cmp.Compare(b.path, a.path))
	})
	for i, b := range found {
		item := domain.RunCleanupItem{Kind: "build_dir", Target: b.path, SHA: b.sha, Classification: cleanupActive, Reason: "latest_build"}
		if i >= keptBuilds {
			item.Classification, item.Reason = cleanupExpired, "older_build"
		}
		c.add(item)
	}
}
