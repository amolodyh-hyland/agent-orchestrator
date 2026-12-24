package factoryrun

import (
	"context"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// artifactHasher streams build artifacts, which are larger than the source-file limit.
type artifactHasher interface {
	HashArtifact(context.Context, string, string) (string, int64, error)
}

// WithRunningVersion supplies the version the running app reports, used to verify install receipts.
func WithRunningVersion(version string) Option {
	return func(s *Service) { s.running = strings.TrimSpace(version) }
}

// packagedVersion is the version stamp of packaged Noetaxis builds. A development
// desktop daemon reports the plain package.json version, so it never verifies an install.
var packagedVersion = regexp.MustCompile(`^\d+\.\d+\.\d+-noetaxis\.[0-9a-f]{7}$`)

func validVersion(v string) bool { return strings.TrimSpace(v) != "" && len(v) <= 200 }

func validBuild(in domain.RunBuildReceipt) bool {
	if in.SessionID == "" || len(in.SessionID) > 128 || !domain.FullCommit(in.MergeSHA) || !validVersion(in.Version) ||
		(in.Signing != "adhoc" && in.Signing != "notarized") || len(in.Artifacts) == 0 || len(in.Artifacts) > 16 {
		return false
	}
	seen := map[string]bool{}
	for _, artifact := range in.Artifacts {
		if !filepath.IsLocal(artifact.Path) || len(artifact.Path) > 1024 || !domain.SHA256Digest(artifact.Digest) || seen[artifact.Path] {
			return false
		}
		seen[artifact.Path] = true
	}
	r := in.Readiness
	if strings.TrimSpace(r.Command) == "" || len(r.Command) > 1000 || r.Passed < 0 || r.Failed < 0 || len(r.InheritedFailures) > 200 {
		return false
	}
	names := map[string]bool{}
	for _, name := range r.InheritedFailures {
		if strings.TrimSpace(name) == "" || len(name) > 512 || names[name] {
			return false
		}
		names[name] = true
	}
	return true
}

func validInstall(in domain.RunInstallReceipt) bool {
	return strings.TrimSpace(in.BuildReceiptID) != "" && len(in.BuildReceiptID) <= 128 && validVersion(in.Version)
}

func (s *Service) verifyBuild(ctx context.Context, run domain.FactoryRun, current []domain.RunEvidence, claim domain.RunBuildReceipt) (domain.RunBuildReceipt, []string, error) {
	claim.Verified = false
	claim.Observed = nil
	prefix := claim.RepoName + ":"
	blockers := []string{}
	observed := domain.RunBuildObservation{Artifacts: []domain.RunBuildArtifactObservation{}}
	ship := slices.IndexFunc(current, func(e domain.RunEvidence) bool { return e.Ship != nil && e.Ship.RepoName == claim.RepoName })
	if ship < 0 || !current[ship].Ship.Verified {
		blockers = append(blockers, prefix+"build_source_unverified")
	} else {
		observed.ShipReceiptID = current[ship].ID
		observed.ShipMergeSHA = current[ship].Ship.MergeSHA
		if observed.ShipMergeSHA != claim.MergeSHA {
			blockers = append(blockers, prefix+"build_source_mismatch")
		}
	}
	root := ""
	session, ok, err := s.store.GetSession(ctx, claim.SessionID)
	if err != nil {
		return claim, nil, err
	}
	if ok && string(session.ProjectID) == run.ProjectID {
		root = sessionartifacts.Dir(s.dataDir, session.ID)
	} else {
		blockers = append(blockers, prefix+"build_session_unknown")
	}
	hasher, _ := s.repos.(artifactHasher)
	unavailable, mismatch := false, false
	for _, artifact := range claim.Artifacts {
		seen := domain.RunBuildArtifactObservation{Path: artifact.Path}
		if root != "" && hasher != nil {
			seen.Digest, seen.Size, err = hasher.HashArtifact(ctx, root, artifact.Path)
			if ctx.Err() != nil {
				return claim, nil, ctx.Err()
			}
		}
		switch {
		case root == "" || hasher == nil || err != nil:
			seen.Digest, seen.Size = "", 0
			unavailable = true
		case seen.Digest != artifact.Digest:
			mismatch = true
		}
		observed.Artifacts = append(observed.Artifacts, seen)
	}
	if unavailable && root != "" {
		blockers = append(blockers, prefix+"build_artifact_unavailable")
	}
	if mismatch {
		blockers = append(blockers, prefix+"build_artifact_digest_mismatch")
	}
	if claim.Readiness.Failed > len(claim.Readiness.InheritedFailures) {
		blockers = append(blockers, prefix+"build_failures_unnamed")
	}
	if claim.Readiness.Passed+claim.Readiness.Failed == 0 {
		blockers = append(blockers, prefix+"build_readiness_empty")
	}
	claim.Artifacts = slices.Clone(claim.Artifacts)
	claim.Readiness.InheritedFailures = append([]string{}, claim.Readiness.InheritedFailures...)
	claim.Observed = &observed
	claim.Verified = len(blockers) == 0
	return claim, blockers, nil
}

func (s *Service) verifyInstall(ctx context.Context, run domain.FactoryRun, claim domain.RunInstallReceipt) (domain.RunInstallReceipt, []string, error) {
	claim.Verified = false
	claim.Observed = nil
	prefix := claim.RepoName + ":"
	blockers := []string{}
	referenced, err := s.evidence(ctx, run, claim.BuildReceiptID, "build")
	if err != nil {
		return claim, nil, err
	}
	observed := domain.RunInstallObservation{RunningVersion: s.running}
	// Any verified build of this run may be installed, including an earlier one when
	// the human rolls back by reinstalling the previous build.
	if referenced == nil || referenced.Build == nil || referenced.Build.RepoName != claim.RepoName || !referenced.Build.Verified {
		blockers = append(blockers, prefix+"install_build_unverified")
	} else {
		observed.BuildVersion = referenced.Build.Version
		if claim.Version != observed.BuildVersion {
			blockers = append(blockers, prefix+"install_version_mismatch")
		}
	}
	if !packagedVersion.MatchString(s.running) {
		blockers = append(blockers, prefix+"install_running_version_unavailable")
	} else if s.running != claim.Version {
		blockers = append(blockers, prefix+"install_running_version_mismatch")
	}
	claim.Observed = &observed
	claim.Verified = len(blockers) == 0
	return claim, blockers, nil
}
