package domain

import (
	"regexp"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ErrRunConflict reports a stale version or changed immutable run intent.
var ErrRunConflict = errors.New("run version conflict")

// ErrRunNotFound reports an unknown run identity.
var ErrRunNotFound = errors.New("run not found")
var fullCommit = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
var sha256Digest = regexp.MustCompile(`^[0-9a-f]{64}$`)

// FullCommit accepts only complete SHA-1 or SHA-256 commit identities.
func FullCommit(value string) bool { return fullCommit.MatchString(value) }

// SHA256Digest validates a lowercase content digest.
func SHA256Digest(value string) bool { return sha256Digest.MatchString(value) }

// RunSource identifies the accepted external source revision.
type RunSource struct {
	Server      string `json:"server,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	IssueID     string `json:"issueId,omitempty"`
	Revision    string `json:"revision,omitempty"`
}

// RunRepoBinding pins a registered owned repository at run creation.
type RunRepoBinding struct {
	RepoName     string `json:"repoName"`
	RepoPath     string `json:"repoPath"`
	WorktreePath string `json:"worktreePath"`
	BaseSHA      string `json:"baseSha"`
	Branch       string `json:"branch"`
	// BaseRef is the ref the owned worktree was based on; BaseBranch is that ref as a
	// branch name with any remote prefix removed. Both are empty for older runs, and
	// BaseBranch is empty when the base was only HEAD or a commit.
	BaseRef    string `json:"baseRef,omitempty"`
	BaseBranch string `json:"baseBranch,omitempty"`
}

// FactoryRun records human stage decisions around an existing implementation session.
type FactoryRun struct {
	ID             string           `json:"id"`
	ProjectID      string           `json:"projectId"`
	TaskID         string           `json:"taskId"`
	SessionID      SessionID        `json:"sessionId"`
	Source         RunSource        `json:"source"`
	DesignDigest   string           `json:"designDigest"`
	PolicyDecision string           `json:"policyDecision"`
	DelegationID   string           `json:"delegationId,omitempty"`
	RequiredChecks []string         `json:"requiredChecks"`
	Repositories   []RunRepoBinding `json:"repositories"`
	Stage          string           `json:"stage" enum:"design,implementation,review,handoff"`
	Version        int64            `json:"version"`
	CreatedAt      time.Time        `json:"createdAt"`
}

// RunArtifact names a hashed file inside an existing owned root.
type RunArtifact struct {
	Root   string `json:"root" enum:"worktree,artifacts"`
	Path   string `json:"path"`
	Digest string `json:"digest"`
}

// RunRepoFacts captures independently observed source identity and working-tree facts.
type RunRepoFacts struct {
	RepoPath     string   `json:"repoPath"`
	WorktreePath string   `json:"worktreePath"`
	BaseSHA      string   `json:"baseSha"`
	HeadSHA      string   `json:"headSha"`
	Branch       string   `json:"branch"`
	ChangedFiles []string `json:"changedFiles"`
	Staged       []string `json:"staged"`
	Unstaged     []string `json:"unstaged"`
	Untracked    []string `json:"untracked"`
	Fingerprint  string   `json:"fingerprint"`
}

// RunCheckReceipt records a human-verified execution result for one exact commit.
type RunCheckReceipt struct {
	Name        string      `json:"name"`
	SHA         string      `json:"sha"`
	Environment string      `json:"environment"`
	ExitCode    int         `json:"exitCode"`
	VerifiedBy  string      `json:"verifiedBy"`
	Output      RunArtifact `json:"output"`
}

// RunCompletion links an owned completion claim to report, artifact and check evidence.
type RunCompletion struct {
	RepoName string            `json:"repoName"`
	ReportID string            `json:"reportId"`
	Attempt  int               `json:"attempt"`
	Facts    RunRepoFacts      `json:"facts"`
	Inputs   []RunArtifact     `json:"inputs"`
	Outputs  []RunArtifact     `json:"outputs"`
	Checks   []RunCheckReceipt `json:"checks"`
}

// RunFinding preserves an exact finding identity and severity.
type RunFinding struct {
	ID          string `json:"id"`
	Description string `json:"description,omitempty"`
	Severity    string `json:"severity" enum:"P0,P1,P2,P3,P4"`
}

// RunReviewReceipt records an independently attributed review of one immutable candidate.
type RunReviewReceipt struct {
	RepoName          string       `json:"repoName"`
	ReviewRunID       string       `json:"reviewRunId,omitempty"`
	ReviewerID        string       `json:"reviewerId"`
	Independent       bool         `json:"independent"`
	ReadOnly          bool         `json:"readOnly"`
	SHA               string       `json:"sha"`
	BeforeFingerprint string       `json:"beforeFingerprint"`
	AfterFingerprint  string       `json:"afterFingerprint"`
	Verdict           string       `json:"verdict" enum:"approved,changes_requested"`
	Findings          []RunFinding `json:"findings"`
	Round             int          `json:"round"`
	Artifact          RunArtifact  `json:"artifact"`
}

// RunShipObservation is what the provider reported about the shipped pull request.
type RunShipObservation struct {
	Merged         bool   `json:"merged"`
	HeadSHA        string `json:"headSha"`
	MergeCommitSHA string `json:"mergeCommitSha"`
	SourceBranch   string `json:"sourceBranch"`
	TargetBranch   string `json:"targetBranch"`
	// BaseBranch is the branch the run's worktree was based on; the target must equal it.
	BaseBranch    string   `json:"baseBranch"`
	BaseContained bool     `json:"baseContained"`
	MergeParents  []string `json:"mergeParents"`
	MergeTree     string   `json:"mergeTree"`
	HeadTree      string   `json:"headTree"`
	OnTarget      bool     `json:"onTarget"`
	// TreeEqual and ApprovedHeadParent are signals only and never hold a receipt.
	TreeEqual          bool `json:"treeEqual"`
	ApprovedHeadParent bool `json:"approvedHeadParent"`
}

// RunShipReceipt records a merge claim; the daemon sets Verified and Observed from its own provider read.
type RunShipReceipt struct {
	RepoName        string              `json:"repoName"`
	PRURL           string              `json:"prUrl"`
	ApprovedHeadSHA string              `json:"approvedHeadSha"`
	ReviewReceiptID string              `json:"reviewReceiptId"`
	MergeMethod     string              `json:"mergeMethod" enum:"squash,merge"`
	MergeSHA        string              `json:"mergeSha"`
	Verified        bool                `json:"verified"`
	Observed        *RunShipObservation `json:"observed,omitempty"`
}

// RunBuildArtifact names one built file, relative to the build session's artifact
// directory, with the SHA-256 the build claims for it.
type RunBuildArtifact struct {
	Path   string `json:"path"`
	Digest string `json:"digest"`
}

// RunBuildReadiness summarises the readiness tests run against a build. Every failure
// must be named as inherited from the source.
type RunBuildReadiness struct {
	Command           string   `json:"command"`
	Passed            int      `json:"passed"`
	Failed            int      `json:"failed"`
	InheritedFailures []string `json:"inheritedFailures"`
}

// RunBuildArtifactObservation is the digest the daemon recomputed for a claimed artifact.
type RunBuildArtifactObservation struct {
	Path   string `json:"path"`
	Digest string `json:"digest"`
	Size   int64  `json:"size"`
}

// RunBuildObservation is what the daemon itself read when the build was recorded.
type RunBuildObservation struct {
	ShipReceiptID string                        `json:"shipReceiptId"`
	ShipMergeSHA  string                        `json:"shipMergeSha"`
	Artifacts     []RunBuildArtifactObservation `json:"artifacts"`
}

// RunBuildReceipt records a build claim; the daemon sets Verified and Observed by
// recomputing artifact digests and matching the source to the verified ship.
type RunBuildReceipt struct {
	RepoName  string               `json:"repoName"`
	SessionID SessionID            `json:"sessionId"`
	MergeSHA  string               `json:"mergeSha"`
	Version   string               `json:"version"`
	Artifacts []RunBuildArtifact   `json:"artifacts"`
	Signing   string               `json:"signing" enum:"adhoc,notarized"`
	Readiness RunBuildReadiness    `json:"readiness"`
	Verified  bool                 `json:"verified"`
	Observed  *RunBuildObservation `json:"observed,omitempty"`
}

// RunInstallObservation is the build version referenced and the version the running app reports.
type RunInstallObservation struct {
	BuildVersion   string `json:"buildVersion"`
	RunningVersion string `json:"runningVersion"`
}

// RunInstallReceipt records a human install; the daemon sets Verified and Observed
// from the referenced build and its own running version.
type RunInstallReceipt struct {
	RepoName       string                 `json:"repoName"`
	BuildReceiptID string                 `json:"buildReceiptId"`
	Version        string                 `json:"version"`
	Verified       bool                   `json:"verified"`
	Observed       *RunInstallObservation `json:"observed,omitempty"`
}

// RunEvidence is one immutable receipt or human stage decision.
type RunEvidence struct {
	ID                 string             `json:"id"`
	RunID              string             `json:"runId"`
	Version            int64              `json:"version"`
	Kind               string             `json:"kind" enum:"created,completion,review,advance,hold,specialist_result,ship,build,install"`
	Actor              string             `json:"actor"`
	Decision           string             `json:"decision"`
	Stage              string             `json:"stage"`
	Confirmed          bool               `json:"confirmed"`
	ConfirmationDigest string             `json:"confirmationDigest,omitempty"`
	RecordedAt         time.Time          `json:"recordedAt"`
	Completion         *RunCompletion     `json:"completion,omitempty"`
	SpecialistResult   *RunResultReceipt  `json:"specialistResult,omitempty"`
	Review             *RunReviewReceipt  `json:"review,omitempty"`
	Ship               *RunShipReceipt    `json:"ship,omitempty"`
	Build              *RunBuildReceipt   `json:"build,omitempty"`
	Install            *RunInstallReceipt `json:"install,omitempty"`
	Observed           []RunRepoFacts     `json:"observed"`
	Blockers           []string           `json:"blockers"`
}

// RunDetail combines durable history with freshly derived evidence blockers.
type RunDetail struct {
	Run              FactoryRun           `json:"run"`
	Evidence         []RunEvidence        `json:"evidence"`
	Observed         []RunRepoFacts       `json:"observed"`
	FeedbackPaused   bool                 `json:"feedbackPaused"`
	FeedbackRevision int64                `json:"feedbackRevision"`
	Feedback         []RunFeedbackReceipt `json:"feedback"`
	NextAction       string               `json:"nextAction"`
	Blockers         []string             `json:"blockers"`
}

// RunFeedbackBinding seals one native-confirmed next turn; it never authorizes a station start.
type RunFeedbackBinding struct {
	ID               string               `json:"id"`
	RunID            string               `json:"runId"`
	RunVersion       int64                `json:"runVersion"`
	ControlRevision  int64                `json:"controlRevision"`
	RepoName         string               `json:"repoName"`
	ReviewEvidenceID string               `json:"reviewEvidenceId"`
	Round            int                  `json:"round"`
	SHA              string               `json:"sha"`
	SessionID        SessionID            `json:"sessionId"`
	TargetDigest     string               `json:"targetDigest"`
	ConversationID   string               `json:"conversationId"`
	Settings         ConversationSettings `json:"settings"`
	Payload          string               `json:"payload"`
	Source           []RunRepoFacts       `json:"source"`
	Epoch            string               `json:"epoch"`
	ExpiresAt        time.Time            `json:"expiresAt"`
}

// RunFeedbackReceipt retains uncertain submissions and native acceptance independently of display.
type RunFeedbackReceipt struct {
	Active                 bool               `json:"active"`
	Binding                RunFeedbackBinding `json:"binding"`
	HoldReason             string             `json:"holdReason,omitempty"`
	State                  string             `json:"state"`
	TurnID                 string             `json:"turnId,omitempty"`
	AttemptedAt            time.Time          `json:"attemptedAt,omitempty"`
	SubmittedAt            time.Time          `json:"submittedAt,omitempty"`
	AcceptedAt             time.Time          `json:"acceptedAt,omitempty"`
	ProviderTurnID         string             `json:"providerTurnId,omitempty"`
	ProviderConversationID string             `json:"providerConversationId,omitempty"`
}
