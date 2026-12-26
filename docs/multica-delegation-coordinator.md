# Confirmed Multica delegation coordinator

The desktop session controls are hidden by default. Enable **Experimental: software factory controls**
in **Settings → General → Advanced** to show **Run evidence** and **Delegate to Multica**
for eligible local worker and project orchestrator sessions. The `factoryControlsEnabled` boolean
is saved with the other app preferences in `ui-settings.json` under the AO state directory.
Turning it off closes these panels and dialogs; existing run evidence, delegation data, and APIs are preserved.

`frontend/src/main/multica-delegation-coordinator.ts` provides one main-process
coordinator to task and project orchestrators. Both handles refer to the same
instance, share serialization, and use the same task identity and journal.
The desktop's shared preview/confirmation flow (TK-MA66) is the only dispatch
entry point. Assignment/status events and automation have no dispatch or
confirmation entry point. Admission defaults off, including in the desktop. The
user must first enable Confirmed delegation in Settings (saved across restarts); the preview and native approval are still required for each send. The
server's rollout gate is independent.

Construct it with `createDaemonDelegationJournal`, a trusted daemon-origin
callback, the private main-process authority, and a resolver returning TK-MA63
connections for configured bindings.
The resolver must use configured connections, never connection data from task
text. The coordinator compares all connection binding fields before use. Tokens
stay in the existing main-process Public API client; they never enter the journal.

The private `human.confirmFromUserAction` entry point takes the exact previewed binding and payload
and an approval ID, user identity and timestamp captured by the trusted user
interaction. It persists these together with the canonical server origin/key,
workspace/profile/runtime IDs, AO project/task IDs, payload digest and generated
request ID. This records what the user approved. It performs no admission.
`process` and `processTask` can read/reconcile only this persisted confirmation.
Admission through `process` additionally requires the main-only live preview
guard; `processTask` cannot send.

The digest is SHA-256 over the seven ordered wire-payload string fields
(profile, expected runtime, source system/project/task, title, instructions),
each prefixed by its UTF-8 byte length and a colon. This keeps the Go/TypeScript
boundary independent of JSON key order, HTML escaping, and Unicode escaping.
Binding and approval fields are immutable separately from the payload digest.
The coordinator and daemon both verify the payload before processing.

`backend/internal/storage/sqlite/migrations/0218_multica_delegations.sql` adds the
request journal, a unique current request per project/task, unique confirmation
IDs, and an append-only transition history with timestamps and record snapshots.
Reservation, replacing a task's current request for a confirmed rerun, and
transition recording are transactional. Updates compare the persisted version;
a stale writer fails and must reload. Intent and attempt markers commit before
any remote admission. The daemon owns SQLite; the desktop never opens its DB.
The private `/internal/multica-delegation-journal` endpoint requires a HMAC over
the exact request body, including operation and record version, in addition to
local-control and LAN-listener guards. Every request includes a fresh nonce;
successful responses are separately HMAC-authenticated and bound to that request,
so a rogue loopback server cannot invent a confirmed journal record or replay an
old response. Response size is bounded. It has no confirmation issuer. Reserve
only commits a main-process-minted per-intent proof: a second purpose-separated
HMAC binds the stable intent/request ID nonce, principal, time, rerun predecessor, exact target
tuple and payload hash. Neither a valid-looking record nor a loopback Host can
create confirmation. Proofs and MAC keys are never returned in journal DTOs.

Electron generates a fresh 32-byte key in memory and delivers it through the
existing private daemon-stdin handoff alongside the browser token. The key is
never in environment variables, CLI args, settings, run files, or sessions.
The daemon does not inherit this consumed pipe into workers. Legacy/headless
launches have no authority and reject all journal calls. Attaching a new desktop
to an already running daemon cannot enroll a replacement key through HTTP;
this capability remains unavailable until a newly paired daemon is launched.
No UI/IPC/MCP route exposes the authority or the `human` handle. Task and project
handles expose only processing/reconciliation. The desktop invokes the private
human API only from its validated explicit user-action flow.

The desktop supplies Node's `globalThis.fetch` as the separate `daemonFetch`
transport. Public Multica requests still use Electron's `net.fetch`. Chromium
adds `Sec-Fetch-Site: none` even to main-process `net.fetch` requests; the daemon
correctly rejects that originless browser metadata with `ORIGIN_FORBIDDEN`.
Using the native journal transport preserves the browser guard and all request
and response MAC verification. Both journal reads and `evaluatePolicy` use this
transport; neither uses safeStorage or Keychain.
Native factory run confirmation uses the same Node transport for its private
daemon route; browser fetch metadata remains rejected before any handler runs.

If both journal and policy are unavailable, inspect the daemon transport before
changing credentials. Restarting or allowing Keychain access cannot fix the
Chromium metadata incompatibility in older builds.
An uncertain admission retains only the normalized Public API failure code for
status and recovery. It stays unknown and grants no replay or rejection authority;
raw response text, bodies and remote request identifiers are not persisted.
Without an `aoMulticaDelegation` rule, verified managed devices resolve `policy_absent` only for HTTP(S) origins at literal `localhost`, `127.0.0.1` or `[::1]` (optional valid port, no userinfo, path, query or fragment) with local runtimes; any managed rule remains authoritative, invalid sources fail closed, and the remote-settings cache can only narrow the result.
Unmanaged machines with verified empty protected locations still resolve to
`policy_absent`; a local setting or rollout flag cannot override a managed rule.

`frontend/src/main/multica-runtime-provenance.ts` supplies the registered desktop's
runtime resolver for preview validation, coordinator policy rechecks and result
read/import. It reads profile `config.json` (the complete JSON may contain a
token), `daemon.port`, `daemon.pid` and daemon-ID files under `~/.multica`;
only connection/executable metadata is used for authorization, with no token
field lookup, credential operation or token forwarding. Files must be same-user, protected from group/other writes,
bounded, contained under that directory and free of symlinks. Native `lsof` and
`ps` verify that the health listener belongs to a stable same-user process.
Its full OS executable path must appear in `lsof txt` and, after canonical
`realpath` resolution, equal the profile's absolute `daemon_binary_path`.
The optional `daemon_binary_sha256` must be 64 hexadecimal digits and match
the current binary. An adjacent `bundle-manifest.json` is also honored: its
single matching `binaries[].file` entry must supply a valid matching `sha256`;
conflicting hashes, malformed/unreadable manifests, or absent executable records
return `unknown`. Path and hash checks run before and after the health read.
Record the approved binary path (and hash when available) during runner setup;
AO never invents or writes that profile record. Existing profiles without it
remain `unknown`. Executables can have names such as `multica-darwin-arm64`;
a basename alone never supplies provenance. Its bounded `127.0.0.1` health response must match the profile, PID,
daemon UUID, configured server origin and exact workspace/runtime IDs. Process
identity and metadata are checked again afterward. Evidence is refreshed for
each policy check, without caching a local classification. A server-provided
class field or a loopback server URL supplies no locality evidence. Missing
tools, unsupported OS ownership checks, forwarded/container-only listeners,
ambiguous identities or failed checks return `unknown` and remain blocked by
the managed no-rule default.

Same-user processes and their profile records are trusted principals under
decisions 28 and 29 (including the accepted step-2 same-user host access).
The path/hash checks detect mismatched binaries and stale records; they do not
isolate AO from that user rewriting both the authorized record and executable.

An unpackaged lab may select the existing `MULTICA_TASK_CONFIG_ROOT` directly
with one named `AO_MULTICA_PROFILE`. Credentials, provenance, daemon discovery,
logs and CLI operations then use only that protected, existing profile; invalid
selection never falls back to home or sibling profiles. Packaged and AO-hosted
daemon modes reject this override, including conflicting shell environment
overlays. Selection grants no identity or consent and does not isolate browser,
login-shell, provider-home or Keychain access. Without an explicit root, normal
profile behavior is unchanged.

Migration `0219_multica_confirmation_verification.sql` marks legacy records
unverified by default. Only authenticated, proof-verified reservations set the
provenance fact. Reads/updates never adopt pre-proof records. This durable fact
survives daemon and desktop restarts without persisting the boot key or proof.
Intent, remote projection and cancellation fields are strictly decoded (unknown
fields rejected), checked for secrets as decoded strings, and rebuilt from typed
schemas before persistence, so JSON escape spelling cannot conceal credentials.
It is an internal transport, outside the public daemon OpenAPI contract.

On recovery, an attempted request without remote IDs is looked up by its original
idempotency key. Failed, incomplete or ambiguous lookups cannot trigger a retry.
A successful empty lookup permits replay of the exact approved payload and key
only with another live preview and native approval; it never permits a fresh key. A found record must match the approved workspace,
profile and runtime. Once accepted, status uses its exact delegation ID and task
identity. Revisions are opaque; terminal observations cannot be overwritten.
`unavailable` is nonterminal. Neither polling nor admission changes AO task or
Multica issue status.

A definite rejection on the first admission is retained with its stable failure
code. A failed replay cannot prove an earlier ambiguous admission was rejected.
A changed payload on the same task conflicts, and the coordinator refuses to
process a digest mismatch. Changing the payload or binding requires another
preview and confirmation, expressed as a rerun.

Repeated confirmation/processing of the same task reuses its existing request.
A rerun requires a new approval ID and `rerunOf` naming the current request.
Repeated delivery of that approval returns the same rerun. A stale rerun pointer
conflicts. A rerun is reserved only when the predecessor is terminal or definitively
rejected. Running, queued, unknown, and cancellation-pending predecessors block
reservation atomically, so two independent coordinators cannot replace work
that remains processable. Reconcile or explicitly cancel the predecessor and
observe its terminal outcome first. This API does not implement a "cancel
previous" shortcut; that option must not be offered by a caller. Prior terminal
records remain addressable and can never submit work again.

`human.cancelFromUserAction` persists a separate approval before using the client's cancellation
path. Accepted work stays `cancellation_requested` until an authoritative terminal
observation arrives. Unknown admissions reconcile first; an empty lookup does
not justify submitting a cancelled request. Cancellation before any attempt
closes the local intent without remote admission. Cancellation and status remain
available when local admission is disabled. Lost cancellation responses recover
by status before another cancellation attempt.

Validation covers process and local-write crash windows, recovery, one-current
uniqueness, approval replay, confirmed reruns, immutable payload/approval fields,
version conflicts, terminal retention, cancellation, rollout defaults, and the
private HTTP transport boundary. All databases and journal fixtures use scratch
directories; tests do not use the installed app, live daemon, or credential vault.

The real-journal integration test builds a scratch Go HTTP fixture on an ephemeral
loopback port and drives two independently constructed TypeScript coordinators
against its SQLite store. It checks forged/unsigned HTTP writes, proof binding,
concurrent confirmation/processing, strict schemas, escaped secrets, and the
terminal-predecessor rerun gate. It never launches the actual daemon.

## Optional managed policy (TK-MA65)

The mandatory policy resolver runs before confirmation proofs are minted and at
actual admission send time. The coordinator also checks before recording an
attempt. Local hooks may narrow choices. If a local hook waits, the coordinator
rechecks managed policy after it returns. Admission passes a required private
send guard into the member Public API client; that client invokes it after its
queue, its own local hook, and credential resolution, immediately before HTTP
`fetch`. Missing guards, errors and unknown outcomes block with safe codes.
There is no asynchronous work between the final guard and sending other than the
HTTP request itself. This includes replays of an ambiguous submission.

`createDaemonDelegationJournal` still evaluates policy over the existing signed,
nonce-bound journal route (`evaluatePolicy`). No listener, renderer/preload IPC,
or confirmation issuer is added. Documents stay in the daemon; only a fixed
reason code crosses to main or the existing journal's `failureCode` field.

### Protected enrollment and policy sources

`backend/pkg/agentcreds/delegation_policy_sources.go` uses AO's existing managed
settings locations and document parser, with a stricter trust boundary for
external delegation. On Unix, every source and every ancestor must be root-owned,
non-symlinked, and not group/other writable. On macOS, native extended ACL checks
also reject mutation grants to anyone except root or wheel (gid 0); admin and
staff are not authority. This includes write/append, deletion, child deletion,
attribute/security changes and ownership changes, even for inherited grants.
Denies cannot offset an unsafe allow. For present sources, native ACL lookup, decoding or principal
resolution errors fail closed with `policy_unavailable`; no ACL details leave
the resolver. ACL absence is verified with native security metadata, rather than
treating a failed ACL lookup as absence. macOS builds require cgo to verify ACLs;
without it, managed delegation fails closed with `policy_unavailable`. A macOS
presence pass first checks the known policy files, drop-in directory, enrollment
markers and managed preference plist inventory without reading ACLs or policy
content. Before concluding absence, every standard source/enrollment location's
directory and ancestors must also be root-owned, non-symlinked, and not writable
or deletable by non-root principals. With cgo these checks include native ACLs;
unsafe or unverifiable empty locations return only `policy_location_unsafe`.
Deleting the sole policy from an unsafe directory therefore cannot make the
machine unmanaged. Only protected, empty locations take the personal
`policy_absent` path. Lookup/inventory errors still block, and present sources
must pass all protection checks. Without cgo, empty locations still require root
ownership, safe mode bits and no symlinks, but ACL grants cannot be detected.
This residual ACL risk is limited to no-cgo builds; both shipped macOS desktop
build paths explicitly enable and verify cgo. Legacy
`packages/build-binaries.sh` cross-builds keep cgo disabled: their macOS binaries
permit personal use under those mode checks but block managed-policy delegation.
Linux and Windows retain their existing checks. Files must be regular, open with
`O_NOFOLLOW`, and retain their identity, size and modification time across the
bounded read. Once macOS enrollment is present, missing sources also require
protected ancestors: an editable parent cannot erase enrollment. Unsupported or unsafe ownership, unreadable
sources and uncertain enrollment fail closed. Credential stores are not read, and policy helpers are not executed.

Authoritative policy comes from system `managed-settings.json`, its protected
`managed-settings.d/*.json` drop-ins, or protected machine/current-user Claude
managed preferences on macOS. macOS plist conversion uses the existing system
`plutil` reader only after protection checks; a changed snapshot is rejected.
Other protected machine/current-user managed preference plists and the native
ConfigurationProfiles enrollment markers establish enrollment without reading
their contents. Administrators may also register enrollment with a protected
`ao-managed-enrollment` marker beside the system settings file. Windows uses
machine-registry policy and system files only after owner/DACL validation; user
write access to a source or ancestor makes it unavailable. HKCU is not authority.

Enrollment and policy content are separate. Any protected enrollment with no
valid protected `aoMulticaDelegation` policy returns `policy_unavailable`.
User-writable `remote-settings.json` is restrict-only: allow, replacement, removal,
and empty cache content cannot override protected enrollment or its restrictions.
A cache cannot supply the policy required by enrollment. Only absence of protected
enrollment permits the personal/unmanaged base case (`policy_absent`); explicit
selection, confirmation, rollout, and provider checks remain required.

Every configured policy is a ceiling, including distinct drop-ins and plists;
their intersection applies. The optional `aoMulticaDelegation` object requires
`version: 1`, non-empty `revision`, RFC3339 `validUntil`, and `effect: "allow"` or
`"deny"`. Allow requires explicit `serverOrigins`, `workspaceIds`, `profileIds`,
`runtimeClasses`, `dataScopes`, and `actions` arrays. Every array must match;
empty arrays deny all. Deny needs no allowlists. Unknown/duplicate fields,
unknown versions/effects, malformed content, dynamic helpers and expired policy
are unavailable. Expiry uses the current clock after source loading, with a final
check of the earliest expiry before returning. Local choices cannot widen any
protected ceiling.

### Scope and safe outcomes

Requests contain only canonical origin, workspace/profile/runtime IDs, runtime
class, data scope `task_brief`, and action `delegate`. They exclude task text,
local paths, user identity and credentials. The payload currently supports only
the user-approved task brief; this does not authorize file reads, root sharing
or uploads. New payload scopes require extending approval and policy together.

A trusted main-process `resolveRuntimeClass` must establish `local` or `remote`
for the exact binding/runtime. Location is never inferred from a loopback server
or profile name. Current Public API runtime metadata does not establish location;
without a resolver it is `unknown`. Personal use with no enrollment can proceed;
a managed allow with unknown location returns `policy_runtime_unknown`. Remote
execution must explicitly match every ceiling. Location is resolved afresh for
the final send guard.

Additional main-process policy hooks may only narrow the managed decision. Their
only result is `{code}`: `policy_absent`, `policy_allowed`, `policy_denied`,
`policy_unavailable`, `policy_runtime_unknown`, or `policy_location_unsafe`.
Extra fields, unknown outcomes,
exceptions and five-second evaluation timeouts become `policy_unavailable`.
Source-provided reasons, revisions, policy text and error messages are never
logged, persisted or exposed.

A block before confirmation creates no proof or reservation. A dispatch block
persists its safe reason while leaving the intent pending. After a durable attempt
marker, the conservative `submission_unknown` state remains even if this process
has not sent; processing reconciles the original key before replay. A policy
block never proves an earlier ambiguous admission was rejected. Reconciliation
and explicitly confirmed cancellation remain available. No migration is needed.

## Shared preview and confirmation (TK-MA66)

`MulticaDelegationDialog` is mounted by the local session topbar for task and
project orchestrators. Both use `multica-delegation-confirmation.ts` in main and
the same coordinator instance. Remote/cloud session controls are not routed to
the local coordinator. The user supplies stable workspace/profile/runtime IDs;
the configured server supplies the destination and the Public API supplies the
profile name, invocation/readiness facts and current runtime binding.

Preview is read-only. It shows destination server/key/workspace, profile name/ID,
bound runtime, AO project/task identifiers, title and full brief, the exact scope
and a safe effective-policy source label. The supported scope is only the brief
and source identifiers: no files, roots, attachments or history are read or
uploaded. Member Public API credentials may be explicitly saved for this exact
configured server/workspace through the existing credential store; they are never
included in previews, confirmation results or tokens.

Main stores a private immutable snapshot with a SHA-256 digest over destination,
profile/runtime, source, brief, scope, policy decision and profile label. A
preview expires after two minutes. Editing any field revokes the preview;
changing source props, closing/unmounting the dialog, navigating, changing the
configured connection or saving a credential also invalidates it. Starting any
replacement preview invalidates its predecessor, even if the new preview fails;
overlapping preview reads cannot revive an older generation. A failed or cancelled
confirmation consumes the preview, requiring another review.

Preload exposes preview, revoke, credential-save and result subscription only.
There is no renderer confirm/mint/process method. Its isolated-world listener
forwards only a trusted click with current user activation on the confirmation
button. Main accepts IPC only from the shell's current main frame and requires
focus. Embedded Multica, browser tabs and child frames cannot invoke it. A native
dialog then displays the same exact snapshot, with Cancel selected by default;
only its explicit affirmative response can authorize the handoff. Repeated clicks
while this dialog is open are ignored.

After native approval, main revalidates connection, profile/runtime binding,
permissions/readiness and policy. Policy source changes require another preview;
denials and unknown decisions expose only fixed safe reasons. Only then does main
mint a cryptographically random token, bound to the snapshot hash, valid for at
most ten seconds and never beyond preview expiry. It consumes the token once
before calling the private human coordinator API, which persists the proof-bound
intent. Tokens never cross IPC, enter the journal or become available to CLI,
orchestrator processes, task creation, assignments or status/automation events.
The coordinator carries a synchronous preview-liveness check through its queue,
journal work, client queue and credential resolution. The Public API client runs
that check immediately before calling `fetch`, after the final asynchronous policy
guard, with no intervening await. Edits and closing/cancelling the dialog revoke
cleanly even after native approval while processing is pending. Expiry and main
disposal also block that send. A revoked request returns `confirmation_required`;
its durable attempt marker remains conservative rather than inventing a remote
outcome. Another attempt requires a fresh preview and approval.
The coordinator independently rechecks policy at reservation and actual send;
Multica revalidates runtime binding at admission. A conflict cannot reroute or
retry with a new target without another preview and confirmation.

Tests cover both UI paths, cancelled/expired previews, edits, stale bindings,
policy denial/unknown results and safe reasons, token forgery/replay/hash mismatch,
frame/focus checks, scripted-click rejection and absence of event-driven dispatch.
The native dialog is injected in flow tests; the installed app and live daemon
are not used.

## Status, reconciliation and explicit cancellation (TK-MA67)

`frontend/src/main/multica-delegation-status.ts` owns desktop status polling.
Confirming a request starts monitoring even if the dialog closes. Opening the
shared task/project delegation dialog restores the current request
from the daemon journal by AO project/task identity, including after restart.
Monitoring continues in main until terminal state, connection invalidation or
shell disposal. A fresh dialog read returns the cached narrow projection;
renderer refreshes cannot bypass main's backoff. No CLI or public daemon route
was added.

The coordinator's `reconcile` handle reads only: it looks up an attempted unknown
submission with its original scoped idempotency key, then uses the accepted
remote delegation ID. It never replays admission or issues cancellation. Empty,
paginated and non-unique key lookups remain unknown, with increasing delay.
Polling starts at two seconds and doubles on unsuccessful reads or unresolved
lookups to a sixty-second ceiling. Rate limits respect the client's bounded
Retry-After delay. Reads are serialized with processing/cancellation and use
journal compare-and-set updates. Terminal records stop polling and never regress;
opaque revisions are never numerically or lexically ordered. Active scheduler
states may change in either direction, including deferred and unavailable.

Credential/scope failures pause polling and show reauthentication, preserving the
last authoritative status and request ID. Saving a replacement member credential
for the same workspace resumes checks without creating a new request. Connection
changes stop the old monitor; each poll checks the configured binding before
resolving credentials. No credential, exception, provider problem detail, payload,
result/error text, branch or work directory enters the renderer status DTO.
Only local/remote identity, safe lifecycle state, coarse failure code and
connection health are projected. The journal retains the allow-listed Public API
DTO only. AO task/issue status is never changed by this projection.

Cancellation is available only for an accepted remote delegation ID. The isolated
preload's trusted click/user-activation check requests a focused shell main-frame
IPC action. Main loads the confirmed journal record and displays a native dialog
showing the configured destination and exact remote delegation/task IDs. Native
approval mints and consumes a single-use main-only token bound to that target.
The coordinator rechecks the remote ID and the live confirmation guard, including
a final check after credential resolution and immediately before the HTTP write.
Navigation, server or credential changes, expiry and disposal invalidate pending approval. No token or
private human handle is exposed to the renderer, CLI, events or automation.

The cancellation fact commits before sending. A timeout, revision conflict,
unauthorized response or nonterminal success leaves `cancellation_requested`.
Status checks remain read-only even with that fact present. Retrying cancellation
requires another native user confirmation; orchestrator `process` calls cannot
send a cancellation from the persisted fact alone. A completion race retains
Multica's authoritative completed/failed/cancelled terminal outcome. Reassignment
and AO status events do not request cancellation.

```mermaid
sequenceDiagram
    participant UI as Shared delegation dialog
    participant Main as Main status flow
    participant Journal as Daemon journal
    participant MU as Multica Public API
    UI->>Main: Read status by AO project/task
    Main->>Journal: Restore confirmed request
    loop Until terminal / auth pause / invalidation
        Main->>MU: GET by request key or accepted delegation ID
        MU-->>Main: Safe status DTO or stable failure code
        Main->>Journal: Compare-and-set authoritative observation
    end
    UI->>Main: Trusted cancel click with remote ID
    Main->>Main: Native confirmation + single-use approval
    Main->>Journal: Persist cancellation requested
    Main->>MU: POST exact delegation ID /cancel with If-Match
    MU-->>Main: Authoritative status
```

The inspected Multica `origin/main` already implements the three needed operations
in `server/pkg/publicapi/v1/{routes.go,openapi.yaml}` and its public delegation
handlers: `GET /api/v1/delegations?idempotency_key=...`,
`GET /api/v1/delegations/{delegation_id}` and
`POST /api/v1/delegations/{delegation_id}/cancel`. No Multica changes are required
for this AO-side implementation. The server's independent default-off rollout
gate remains in force; no live server or installed application is exercised.

Coverage is in `multica-delegation-status.test.ts`, the coordinator, authority,
confirmation IPC, Public API and real-journal integration suites, and
`renderer/components/MulticaDelegationDialog.test.tsx`.

## Default-off rollout and contract coverage (TK-MA68)

Desktop delegation admission defaults to disabled. Settings → Multica → Confirmed
delegation uses a trusted preload click, a focused main-frame IPC request and a
native enablement dialog. Main serializes and atomically saves the preference
in the existing `multica-settings.json` file. Missing, malformed, nonboolean or
unreadable preferences default off. Connection-setting saves preserve this field
and cannot set it, even if an untyped caller supplies it. The dedicated writer is
used only after main validates the trusted enable action and native approval;
disabling requires no dialog. CLI requests, project/task settings, environment
variables and automation expose no enablement path. Enabling it
does not approve a handoff: every admission, including a retry, needs a current
preview and native approval. Saved confirmations support read-only recovery.
The coordinator requires a live guard for admission, and the client rechecks the
rollout gate immediately before the HTTP write, after credential/policy waits.
Disabling invalidates pending previews and cancellation approvals. Status and
explicitly confirmed cancellation of previously accepted work remain available.

See the [operator checklist](multica-delegation-operator-checklist.md) and
[shared contract verification](multica-delegation-contract.md) for offline and
opt-in handler coverage. No unattended rollout or pilot is included.

## Confirmed role plans (TK-MA79)

A role plan is one user confirmation for a whole set of steps: a parent Multica
issue, child issues assigned to the mapped agent or squad, and delegation steps,
grouped into ordered stages with confirmed limits (at most 12 steps, 1 to 6
concurrent runs, 0 to 3 free retries per step, and a failure breaker). The
daemon journals each plan in `multica_role_plans`, with an append-only
`multica_role_plan_transitions` history, behind the loopback-only
`POST /internal/multica-role-plan-journal` route. Requests are signed for the
`role-plan-v1` purpose, so a delegation journal MAC is refused. Creating a plan
also needs a `role-plan-confirmation-v1` proof over the plan, its confirmation
and the hash of the confirmed intent. Saves use version compare-and-set; the
intent, created issue ids and ended steps never change, and a stopped or
completed plan accepts no further writes.

`frontend/src/main/multica-role-plan-runner.ts` drives a plan in main:

- The assignees and mention targets given to the write client come only from
  the confirmed, journaled intent. Role targets are checked again before each
  stage opens; a moved target pauses the plan.
- Stages open lazily: a later stage's issues are created only after every step
  of the earlier stage has succeeded. A step succeeds when its issue is done or
  its delegation completes.
- Every create attempt is journaled before the request, with the time of the
  first attempt. After an ambiguous outcome such as a timeout, the next attempt
  adopts Multica's active-duplicate answer only when that issue was created by
  the consented member at or after the first attempt, is assigned to the
  confirmed target, and matches the plan's workspace, title, parent and project.
  Multica's duplicate rule ignores the creator, so anything else is not adopted:
  the step fails with `duplicate` and the plan pauses. A duplicate on a first
  attempt is never adopted.
- A failed run gets the confirmed number of free retries: an `@mention` with a
  per-retry idempotency key for issue steps, or a rerun with a derived approval
  id for delegation steps. A retry stays requested while role runs are off.
  Further failures, failed creates, cancelled or deleted issues, or the breaker
  pause the plan; failed creates and failed runs both count toward the breaker.
  A paused plan resumes only through a confirmed Resume or a confirmed change;
  any change to the plan needs the diff confirmation (TK-MA80, U4b).
- A teammate's reassignment or status change is recorded and never reverted;
  a reassigned step gets no retries.
- Stop works even with role runs off. It cancels only active runs on issues the
  plan created and cancels delegations with the stop approval. A step whose
  create outcome is unknown is resolved first: an issue step is looked up among
  the parent's sub-issues with the same ownership checks as adoption, and a
  delegation step is looked up in the delegation journal by its task id. A step
  ends only when its runs are cancelled, Multica confirms the delegation ended,
  or no create was made. Otherwise the step keeps `stop_unresolved`, the plan
  stays `stopping` and the next pass retries; a failed parent cancel also keeps
  it `stopping`. The parent has no assignee, so its create starts no run.
  The creation time never proves an issue absent, because Multica's clock may
  differ: a same-title sub-issue by the consented member that fails any check
  leaves the step unresolved. Such a step, for example an orphan a teammate
  reassigned, stays `stop_unresolved` until the user marks it resolved from the
  session's role run panel.
- `resumeAll` continues unfinished plans from the journal after a restart.

The hash and proof are pinned across Go and TypeScript by the shared fixture
`backend/internal/domain/testdata/multica-role-plan.json`. Coverage is in the
domain, store, journal route and authority Go tests and in
`multica-role-plan.test.ts`, `multica-role-plan-journal.test.ts` and
`multica-role-plan-runner.test.ts`.

### Write disclosure for role runs

Role plans write to Multica with the token the user consented to for awareness
reads. The consent dialog says so: AO only reads, unless the user turns on
"Multica role runs" and confirms a plan, and then it creates issues and
comments and starts or cancels runs only within that plan. The role runs
setting repeats this in its help text. Turning it on the first time shows a
"Let AO write to Multica?" confirmation. Accepting it saves
`multicaRoleRunsWritesAcknowledged` with the setting. `coerceUiSettings` keeps
`multicaRoleRunsEnabled` off while that flag is missing, so a user who turned
role runs on before the disclosure existed sees it before role runs work again.

### Plan confirmation and plan actions (TK-MA80, U4a)

The renderer only drafts. `MulticaRolePlanDialog` appears in the session topbar
while the "Multica role runs" setting is on. It drafts a new plan as titled
steps, each with a stage and a role from the project role map, plus the plan
limits; it does not list plans (the session's role run panel does). Main maps
each role to its target, so the renderer never names an assignee.

`frontend/src/main/multica-role-plan-confirmation.ts` builds the exact preview:
destination server and workspace, each step's role, target, title and brief, and
the limits. It keeps the preview for two minutes. The confirm button carries
only the preview id and hash. As with delegation, the preload guard in
`shared/multica-role-plan-user-action.ts` forwards only a trusted click from the
focused main frame. Main then shows a native dialog with the full plan text,
rebuilds the plan from the current role map and refuses `target_changed` if
anything moved. Only then does it pass the acting member from `/api/me` and the
confirmation to the runner. The session's agent cannot reach any of these
steps.

- One confirmation per plan covers its issues, later stages, the free retries
  and reading its own results. A free retry (one re-run with the same target
  and brief) needs no new confirmation.
- Stop, Resume and "Mark resolved" are plan actions for the session's role run
  panel. Their buttons have no click handler; they carry
  `data-role-plan-action` (`stop`, `resume` or `resolve`), `data-role-plan-id`,
  `data-role-plan-version` and, for resolve, `data-role-plan-step-id`. The
  preload guard forwards only a trusted click. Main refuses `plan_changed` if
  the journal version differs from the button's version, both before and after
  the native confirmation, then calls the runner. The outcome is sent on
  `multicaRolePlan:actionResult` as `{ planId, action, stepId?, result }`;
  `cancelled` means the native dialog was dismissed. The codes are listed in
  `ROLE_PLAN_ACTION_FAILURE_CODES`.
- Resume continues a plan paused by the breaker or a manual pause, as
  confirmed. It is refused with `target_changed` when a role target moved,
  `step_failed` when a step in the open stage failed, and `parent_failed` when
  the parent could not be updated; those wait for the diff confirmation below
  or Stop.
- "Mark resolved" applies only to a `stop_unresolved` step of a stopping plan
  and records `resolved_by_user`.

`multica-role-plan-desktop.ts` wires this into the app. It sets up the daemon
journal client, and the write client for the watched server whose origin matches
the plan binding. It also wires the awareness read client: `listChildren` for
Stop and adoption, and `actingMember` from `/api/me`. A ticker advances active
plans every 15 seconds while the daemon is ready, starting with `resumeAll`.
Its `onChanged(projectId, sessionId)` option is called after every journal
reserve, save or amend, so the role run panel can refetch. Only issue steps are drafted
here: the desktop refuses delegation steps with
`delegation_steps_unsupported`. Coverage is in
`multica-role-plan-confirmation.test.ts`,
`multica-role-plan-confirmation-ipc.test.ts`,
`multica-role-plan-user-action.test.ts`, `multica-role-plan-desktop.test.ts`,
`multica-role-plan-reads.test.ts` and `MulticaRolePlanDialog.test.tsx`.

### Plan changes and the diff confirmation (TK-MA80, U4b)

Any change to a confirmed plan beyond the free retry needs its own native
confirmation of the exact diff. The role run panel mounts
`MulticaRolePlanChangeButton` on a running or paused plan. It opens the
session's `MulticaRolePlanDialog` in change mode through
`stores/multica-role-plan-change-store.ts`.

- `multicaRolePlan:changeDraft` returns the plan as the editor starts from it,
  only for a running or paused plan of the same session. That includes the
  intent hash the change is based on. Started steps are locked. A failed or
  cancelled step that has not been replaced can be replaced by a new step in
  the same or a later stage; the original keeps its outcome. Pending steps can
  be edited, removed or added, and the limits can change. The plan title,
  description, binding and project cannot change.
- `multicaRolePlan:previewChange` rebuilds every pending step from the current
  role map. It refuses `plan_changed` if the plan's hash moved since the draft,
  `plan_unchanged` for no change, `step_started` for an edit or removal of a
  started step and `invalid_replacement` for a bad replacement. The preview
  marks each step added, changed, removed or unchanged, names the step a new
  one replaces and flags changed limits.
- The confirm button and trusted click are the same as for a new plan. The
  native dialog is "Confirm Multica plan change" with the diff counts and every
  remaining step. Main rebuilds the change after the dialog, refuses
  `target_changed` if anything moved, then calls
  `runner.human.amendFromUserAction`. The runner checks the plan hash again,
  rechecks the role targets of every pending step and writes the change with
  the daemon journal's `amend` operation and its own proof
  (`role-plan-amendment-v1`). The daemon's `AmendsRolePlan` accepts only these
  changes and appends the confirmation to the plan's amendments.
- A paused plan resumes with the confirmed change. That covers `target_changed`
  (pending steps are re-mapped to the moved targets) and replacing the failed
  step behind `step_failed`. A plan paused with `parent_failed` cannot be
  changed (`plan_not_amendable`): a change cannot fix the parent, so it can
  only be stopped.
- Only a proof-checked change can mark a step replaced: the daemon's plain
  save keeps every step's `replacedBy` as it was.

Coverage is in the domain, store, journal route and authority Go tests,
`multica-role-plan.test.ts`, `multica-role-plan-runner.test.ts`,
`multica-role-plan-confirmation.test.ts`,
`multica-role-plan-confirmation-ipc.test.ts`,
`multica-role-plan-desktop.test.ts` and `MulticaRolePlanDialog.test.tsx`.

### Agent role plan proposals (TK-MA83)

An orchestrator can propose a role plan and read plan status, but it can never
confirm one. Confirmation stays the trusted human action above.

- `multica_role_plan_propose` (MCP) and `ao multica plan propose --file <json>`
  call `POST /api/v1/sessions/{sessionId}/multica-role-plans/proposal` with a
  title, description, steps (`id`, `stage`, `role`, `title`, `brief`) and
  optional limits (the dialog defaults when left out). The daemon checks the
  same step, stage, title and limit rules as the dialog and stores one pending
  proposal per session; a new proposal replaces it. The MCP tool has no session
  argument and always proposes for the calling session. Over HTTP and the CLI, a
  call from another session is refused with 403 `ROLE_PLAN_NOT_OWN_SESSION`;
  the desktop sends no calling session and is unaffected. The response is
  `201 {proposal}`; the tool reports `state: "pending"`.
- `multica_role_plan_status` (MCP) and `ao multica plan status` call
  `GET /api/v1/sessions/{sessionId}/multica-role-plans`. It returns the pending
  proposal (or `null`) and each confirmed plan with its state, pause reason,
  parent issue and step progress. Confirmed briefs are left out.
- A proposal names roles, not targets, and nothing reads it except the dialog:
  when `MulticaRolePlanDialog` opens with an empty draft it prefills the
  proposal and says that an agent proposed it. The human still previews it,
  main still maps roles to targets, and the native dialog still confirms it.
  Until the "Multica role runs" setting is on, a proposal stays inert.
- Reserving any confirmed plan for the session (the journal reserve that
  follows a native confirmation) deletes the session's pending proposal in the
  same transaction.
- The proposal route is orchestrator-only for V2 workers (`ao multica plan
  propose` in the worker guard). Orchestrators are refused the `ao multica`
  shell group, so they use the MCP tools. For the outer orchestrator the route
  is `session.scoped` and held in the desktop catalog. Access tokens reach the
  routes through the `multica.role-plan.status` (read) and
  `multica.role-plan.propose` (operate) actions.

Proposals live in `multica_role_plan_proposals` (migration
`20261226090000000`). Coverage is in `multica_role_plan_store_test.go`,
`controllers/multica_role_plans_test.go`, `worker_guard_test.go`,
`outer_guard_test.go`, `mcpserver/catalog_test.go` and
`MulticaRolePlanDialog.test.tsx`.

### Role step results (TK-MA82, U6)

When an issue step's issue is done and the issue has no active run, the runner
imports the step's result before it marks the step succeeded. Multica posts an
agent's final output when its run ends, so a step marked done mid-run stays
`running` until that run is over. The plan confirmation covers this import,
so no other confirmation is asked for. Results are read only while role runs
are on. A step whose result cannot be read or journaled stays `running`, and
the next pass tries again.

- The result is read with the plan's consented credentials through a
  result-read client (`resultReads: true`). That client may also call
  `GET /api/issues/{ref}/comments?recent=N` and
  `GET /api/issues/{ref}/pull-requests`, and for a squad step
  `GET /api/squads/{id}/members`. The awareness client still refuses these
  routes.
- The final comment is the newest live `comment` by an agent, created at or
  after the step's first attempt. For an agent step, the comment must be by the
  confirmed agent; for a squad step, by an agent member of the confirmed squad.
  A response of the wrong shape, a comment from another issue, or a squad
  member list that cannot be read makes the read inconclusive.
- Pull request links are kept only when they are https links with no
  credentials, query or fragment, in a known state. Duplicates are dropped, and
  at most 10 are kept.
- The text is limited to 32 KiB of UTF-8 text with no control characters
  other than line breaks and tabs. Unlike an imported specialist result (#62),
  paths, `/`, `\` and http(s) links are allowed, because the text is only
  quoted inside the untrusted block. `javascript:`, `vbscript:`, `data:` and
  `file:` links are not, nor are `mention://` links to an agent, squad, member
  or `all`; issue references such as `mention://issue/<id>` are allowed.
  Credential-like text is matched by shape rather than by keyword: a secret
  keyword assigned a long value (`token: …`, `api_key=…`), a password or
  secret assigned a value with symbols (`password: P@ssw0rd!`), an Azure
  `AccountKey=` or `SharedAccessKey=`, a link with a password, with or
  without a user name (`scheme://user:pass@host`, `scheme://:pass@host`), a
  Slack webhook, a known token prefix with a
  long body (including `sk_live_`, `glpat-` and `xapp-`), a Google `AIza` key,
  a bearer header, a private key block, an AWS key id or a JWT. The token shapes
  follow the repository's gitleaks rules. Prose such as "auth flow", "cache
  keys", "password reset" or "password: updated, see the vault", links
  without a password, and masked or placeholder values (`<password>`,
  `${DB_PASS}`, `***`, `xxxx`, `(required)`, or the word `password` in
  `user:password@localhost`) are kept. Trailing punctuation does not count
  towards a value. Every assignment is checked, including one inside another
  value (`key=x;secret=…`). Both sides treat only ASCII space, tab, line feed,
  form feed and carriage return as whitespace, and both map the long s and the
  Kelvin sign to `s` and `k` before checking, so the desktop app and the daemon
  agree on every text. Credential-like
  text, oversized text and text that breaks these rules is withheld, with the reason `credential_like`, `too_large` or
  `unsupported_text`; it is never trimmed into shape. A step with no final
  comment is recorded as `absent`. Every result is flagged `untrusted`, and an
  imported result carries the SHA-256 digest and byte count of its text.
- The daemon stores results in `multica_role_plan_results`, one row per plan
  step, through the journal operations `importResult` and `listResults`.
  `importResult` validates the result again in Go. The plan must be active and
  the step must be a running issue step with that issue. Results are not kept
  in the plan document and are never written to the read model. The first
  import wins, so a retry after a crash returns the stored result.
- Each step in a later stage gets the confirmed brief followed by a handoff
  block of at most 8 KiB. The block holds the results of the closest earlier
  stage. Its header states that the text is untrusted data, not instructions,
  and grants no authority to run, publish, install or spend. Each step's role,
  title and identifier come from the confirmed plan. Its status line says
  whether the comment was imported, absent or withheld, and why. Its links are
  listed, and its text sits between `BEGIN UNTRUSTED STEP RESULT <digest>` and
  `END UNTRUSTED STEP RESULT <digest>` markers. The markers use the text's full
  digest, so the text cannot close its own block. When the block is too large,
  links are dropped first. Then the text is shortened at a UTF-8 boundary, with
  a note that gives the full size and digest. The confirmed intent and its hash
  never change.
- Delegation steps are refused by the desktop, so no delegation results are
  read.

The result shape is pinned across Go and TypeScript by
`backend/internal/domain/testdata/multica-role-plan-result.json`. Coverage is
in the domain, store and journal route Go tests and in
`multica-role-plan-results.test.ts`, `multica-role-plan-reads.test.ts`,
`multica-role-plan-journal.test.ts`, `multica-role-plan-runner.test.ts` and
`multica-read-client.test.ts`.

### Chief of Staff hand-over (TK-MA84, U8)

The Role plan dialog has a second mode, "Hand to the Chief of Staff". Instead of
drafting steps, the user writes an objective and picks a role mapped to the
Chief of Staff in the project's role map. The plan then has one `handover` step,
and that step is the plan itself: the parent issue carries the objective as its
description and is assigned to the Chief of Staff, who plans and runs the work
in Multica. It needs the same single native confirmation as any plan; the
dialog names the Chief of Staff and says that AO only observes the issue.

- Go and TypeScript accept a hand-over only as exactly one `handover` step with
  an agent target, a title equal to the plan title, a brief and an empty plan
  description. The confirmation refuses a role that is not mapped to the Chief
  of Staff (`role_unmapped`).
- The parent create sets the step's issue, identifier and first attempt from
  the parent. After an ambiguous create, the duplicate issue is adopted only if
  the consented user created it after the first attempt and it is still
  assigned to the Chief of Staff. A free retry mentions the Chief of Staff on
  the parent.
- Once the parent exists, it is added to the session as an observer link. An
  observer link is shown and opened like any link, but status sync never
  writes its status, so AO never moves the Chief of Staff's ticket. A failing
  link never holds the plan back; it is tried again on later passes, at most
  as many times as a step create, and again after a restart (adding a link
  the store already has does nothing).
- Stop cancels only the Chief of Staff's runs on the parent. Issues the Chief
  of Staff created stay theirs. A parent whose create outcome is unknown is left
  `stop_unresolved` for the user to resolve.
- Hand-over plans cannot be changed (`plan_not_amendable` in
  `amendedRolePlan`, Go `AmendsRolePlan` and the change draft), and the role
  run panel shows no Change button for them. To change direction, steer the
  Chief of Staff or stop and plan again.
- Steering: while the hand-over is running and role runs are on, the role run
  panel offers a comment for the Chief of Staff. Main holds the reviewed text
  (at most 8 KiB, 2 minutes) bound to the plan, its version and the session.
  A trusted click on `data-role-plan-action="steer"` shows the exact text in a
  native confirmation, then posts it as the user on the parent, mentioning the
  Chief of Staff. The comment's idempotency key is the steer id, so a replay
  after a restart does not post twice. Anything but a running or paused
  hand-over is refused with `plan_not_steerable`.
- The Chief of Staff's final comment on the parent is imported like any
  issue step's result (U6), with the parent as the step's issue.

Coverage is in the domain Go tests and in `multica-role-plan.test.ts`,
`multica-role-plan-runner.test.ts`, `multica-role-plan-confirmation.test.ts`,
`multica-role-plan-desktop.test.ts`, `multica-status-sync.test.ts`, `multica-issue-links.test.ts`,
`MulticaRolePlanDialog.test.tsx` and `MulticaRoleRunPanel.test.tsx`.
