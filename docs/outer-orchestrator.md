# Outer orchestrator M1, M2 and M3

The host binding uses an ordinary orchestrator in its own repository-free Project.
Explicit desktop setup selects the existing Codex Chat settings. Setup and passive
reads do not submit a turn. The allowlist stores immutable Project IDs independently
of the selected-project cockpit. Removing a Project fences retained history and
requires a fresh remaining-scope conversation; historical sessions remain guarded.
A failed first launch retains the anchor and its saved settings. The console
offers an explicit setup retry; passive reopen does not retry that launch.

`domain/outer.go` defines the binding and authority vocabulary. `service/outer`
owns setup, scope and observation. SQLite migrations 0229 onward retain the host
binding, append-only timeline, exact requests, scope credentials and reservations.
Existing run records, report receipts and factory feedback holds remain independent.

Only a focused trusted desktop Send may issue one exact human request. Public
authorship fields are labels. Alternate outer input, active steering and promotion
to steering remain held. Cross-project actions use the finite M2 adapters below. Queueing a bound Send does not
extend its two-minute submission deadline. Restoring observation never grants a
new turn or replays an uncertain submission.

M1 binds visible plain-text Send content. Skills, excerpts and attachments whose
expanded bytes lack a pre-Send preview stay held. Native tool use within an
authorized turn retains the existing permissions. Pending native approvals and
input replies name the exact interaction and original authorized turn.

The Codex RPC writer checks authority after acquiring its serialized write lock.
The request journal records an attempt before any bytes, and an ambiguous result
cannot be retried with that request. Exact setup, scope and other native control
payloads use a separate immutable private journal; the public timeline carries
digests and safe metadata. Restored receipts include earlier outer generations.

Admission and its passive capacity view share the same observed counts. Outside
workers and reviewers consume capacity; unknown activity holds new admission.
The view shows foreground-reserve overage without stopping unrelated work.

Owned asynchronous setup retains its exact native identity across the background
launch and rechecks it before work begins. Project-local service contexts recheck
their caller generation. Queued requests hold if a labeled session revision,
report projection or run version changes before submission.

Project-local credentials cannot read the outer's cross-project projections.
Outer reads require the current native owner and hold retained/replaced history.
Anonymous requests and project-local credentials cannot obtain these projections.
The desktop uses a separate bounded preload/main read channel and a private,
purpose-separated request and response MAC. That passive authority cannot issue
a human request or authorize a turn. Current outer runtimes receive only current
scope receipts and audit rows; the trusted desktop retains historical visibility.
Each Project cockpit links to its bounded affected-Project timeline. That filter
includes request-bound native events and scope removals, and remains available to
the trusted desktop after removal from the outer allowlist. Opening it changes no
scope and starts no conversation.
An incoming
sender's known identity does not establish its content provenance: it remains
labeled unknown and inert. These credentials do not isolate same-account clients.

Send stages include the visible scope revision, native generation and settings
digest. A change before native issuance holds the request, as does a later change
at queue drain or final write. Rejected native Sends retain their exact private
payload and audit link without creating executable queue entries.
When a passive binding arrives after typing, the composer stages the existing
visible draft without submitting it or requiring another edit.

The journal covers logical operations and observable native invocation events.
It does not claim syscall coverage, same-account process isolation, a spending
cap, or a hard host-wide concurrency cap. Native permissions remain authoritative.

`npm --prefix frontend run test:outer-integration` exercises the renderer,
private main-process handlers, real HTTP router/services and disposable SQLite
with a race-enabled fake provider. It covers setup/settings, exact Chat Send,
native pending replies, affected-Project audit, fresh reduced-scope replacement,
uncertain receipts and passive restart. The OS gesture is simulated at the
private preload boundary; separate preload tests reject scripted DOM events.
The fixture starts no daemon, listener, installed application or model process.

`httpd/outer_ownership_test.go` applies behavioral negative and supported-caller
matrices to the protected route manifest, including actual durable ownership and
the automation deletion controller. `cli/outer_caller_e2e_test.go` carries the
owned launch credential through the CLI transport to real report persistence,
rejects forged/missing/stale and cross-Project callers, and preserves inert
daemon report production. Unsupported controls remain held across that inventory.

Desktop forms that prepare their payload asynchronously (including New Task,
standalone tasks and Project Settings) use the shared native confirmation after
an explicit router hold. The dialog previews the frozen route, target and body;
only its trusted preload gesture submits it. `httpd/outer_desktop_routes.json` is
the finite catalog shared by the renderer, main process and daemon, checked
against every protected route. Every catalog key and native control must also
resolve to a live route under the same pattern, so a route that upstream retires
or renames fails the tests instead of lending its mode to whatever later reuses
that URL. URL ownership still comes from stored resources.
Only the attachment-upload flag can cross as a header. Native HTTP receipts
preserve controller validation errors and status; closing, aborting or expiring
the confirmation never resends or claims that an uncertain attempt was canceled.
Credential fields are masked in the preview. These ordinary desktop request
journals retain the route and immutable request/control digests, preserving
single use without duplicating secrets; dedicated outer request journals keep
their existing exact-content contract. Raw GitHub daemon writes share this
transport; remaining direct renderer fetches are reads or cloud/remote requests.
This compatibility path cannot target the outer anchor, issue outer turns or
enable an outer-origin adapter. Existing outer Send and pending replies retain
their dedicated native bindings. Payloads over the bounded staging limit,
background preparation/readiness, prompt suggestions, unbound shell controls,
bulk cleanup and wildcard interfaces show a hold rather than authenticating
legacy requests. Remote/mobile/web clients receive no native privilege.

The desktop integration also mounts the actual task composer and settings form,
uses the ordinary API client through the real router, and confirms that enrolled
Project and standalone tasks and Project settings need the exact native gesture.
Scripted confirmation clicks and identical anonymous REST requests stay held.


## M2 confirmed actions

`AO_OUTER_M2_ACTIONS=1` opts a separately launched build into the three adapters.
The default is off. This setting does not start a turn, approve a plan, install
anything or activate another interface. Existing launch settings and native
permission gates still apply.

The outer uses `ao outer view` to inspect its current request and
`ao outer plan --file manifest.json` to propose concrete instances. The CLI carries
the owned scope credential; environment identity labels grant no authority.
There is no CLI approval command. A proposal is inert and is sealed once for its
original human request. The desktop obtains the actual sealed journal through
its private read channel, displays the original request, full ordered manifest,
identities, settings, sources, destinations and digest, then asks for one native
confirmation. Execution permission and source clarification/disclosure consent
are separately audited within that interaction. Decline permanently cancels
that manifest. Changed content requires a new human request. The outer console
keeps selected-project lifecycle shortcuts held; confirmed plans are its only
cross-project action surface.

The finite operations are `send`, `spawn`, `kill` and `retire`:

- `send` names an existing eligible Codex Chat project coordinator and exact
  plain text. It never ensures, restores or resumes the target.
- `spawn` names one Project, exact new task branch, plain text and explicit
  model, effort and permissions. The existing manager creates the owned task
  worktree, enrolls the worker before launch, and starts Chat without an opening
  turn. The separate exact approved turn uses the ordinary controller afterward.
  Projects with setup commands or shared symlink provisioning hold this adapter;
  they cannot become an implicit installation or heavy-job path.
- `kill` and `retire` name an already participating worker and stop only that
  execution. Worktrees, artifacts, restore inventory and containers are retained.
  Neither action authorizes cleanup, a replacement or a later continuation.

Example proposal (the model and identities must match the intended real targets):

```json
{
  "requestId": "exact-current-human-request-id",
  "sourceProjects": ["source-project-id", "destination-project-id"],
  "actions": [
    {
      "operation": "send",
      "projectId": "destination-project-id",
      "sessionId": "exact-existing-coordinator-id",
      "text": "Exact outgoing content",
      "config": {},
      "dependsOn": []
    }
  ]
}
```

Dependencies are one-based indexes of earlier manifest entries. The maximum is
16 concrete operations; there are no wildcard or future targets. The passive
view bounds full manifests to the eight most recent plans; older journals and
receipts remain retained. An action can wait in the existing Chat queue, but its
two-minute submission deadline starts at native confirmation and never extends.

Migration 0233 adds immutable plans, action attempts and retained participant
snapshots. It reuses the monitoring participant vocabulary and holds feedback,
review starts, automatic spawning and alternate input for enrolled executions.
A worker-only plan also enrolls its existing project report recipients before
launch; later coordinators in that Project inherit the same continuation hold.
Outgoing messages display the outer request and immutable source labels at the
destination, including after a queued delivery, without changing approved text.
Existing confirmed factory-run review gates remain independent: a generic M2
send cannot replace an exact-head review continuation approval. Unsupported
steer, terminal, ensure/delegate, restore/resume, review and release adapters
remain held.

Every continuation has its own immutable request and turn link. Final eager and
deferred writes recheck scope, pause, current owner, settings, sources, epoch,
expiry and station admission. New workers reserve a background station before
launch and retain it through uncertain submission. The same 2-station/1-heavy
accounting releases a failed spawn only with durable, definitive prelaunch
no-start evidence. Launch uncertainty retains the original reservation.
Foreground reservation still applies. No plan grants a child execution
or feedback turn. Selected-project reads retain transitive imported sources;
removing a source holds reimport through another Project's retained content.
Confirmed worker branches must be new and retain the sealed name in every
repository. Local or remote collisions hold before worktree creation; allocation
never substitutes a suffix or checks out a branch that appeared during a race.
If a later repository fails, completed worktrees remain intact and their inventory
and root path are persisted before the unstarted worker is marked terminated,
including after request cancellation or restart.
Reads exceeding 1,000 imported source records per Project hold rather than
discarding labels from the history.

The existing native acceptance and settlement hooks update the original request
and action receipts. Submission is single use even when its result is unknown;
late native acceptance may reconcile the original handle after expiry. Restart
never replays an action or revives its authority. Unknown reservations remain
visible until exact settlement evidence. Partial completion is visible and
uncompleted dependencies hold; independent listed actions can proceed within
their original authority and capacity. Results and feedback never wake the outer.

Focused coverage includes real router/controller/storage paths with synthetic
providers, both final transport seams, omitted/forged authority, sealed-plan
changes, concurrent/replayed approval, queue expiry, pause/settings/generation
changes, source removal, unknown receipts, preserving stop and held adapters.
No model or provider call is needed for these checks.


## M3 exact native reviews

The existing default-off `AO_OUTER_M2_ACTIONS` gate also controls M3. A sealed
`review.trigger` action names a worker, its already-owned canonical PR URL and
40-character head SHA in `review`, plus explicit model/effort and fixed `auto`
permissions in `config`. It uses the existing Codex Chat reviewer with read-only
launch permissions. Existing passes on that head hold. A missing live reviewer owner or a configuration replacement holds instead of implicitly restoring or switching it. There is no automatic
re-review, restore, switch, rerequest, submit, thread resolution or fix turn.
`review.cancel` additionally names the exact running `runId`; sibling passes or
changed reviewer identity hold cancellation rather than expanding its scope.

The native plan dialog displays those exact bindings. Participant snapshots and
feedback holds precede review launch. The generated native reviewer prompt is
bound once to that action's request and reviewer conversation, generation and
settings. Queue drain and the serialized Codex transport writer revalidate it.
Reviewer cancellation has the same final-write check. Reviewer stations use the
existing 2/1 admission and native acceptance/settlement receipts; ambiguous launch
or delivery retains its reservation. A definitive preflight rejection releases its station only with journaled no-start evidence; it grants no retry. No result wakes or continues any execution.

An approved fresh M3 reviewer receives one session credential solely in its
process launch environment. No secret is put in model input, transcript text or
tool-command prefixes. Every approved Spawn/Notify turn rotates daemon-side
run/head metadata on that existing credential; it sends no new capability. A
live pre-M3 reviewer without that credential holds before dispatch with a
journaled no-start receipt, rather than restoring or replacing the controller.
Old prompt-issued credentials are rejected. Cancellation clears the active
binding, and the verdict writer rejects cached contexts after binding rotation
or cancellation. After matching native turn acceptance the reviewer can use the
existing `ao review submit` transport with its inherited process environment to
record only the bound verdict through
the existing review service. The binding is checked again at the atomic verdict
and audit write. It cannot read other API content, submit sibling results, enable
feedback or launch another turn. Results retain `autoInjectReview=false` and do
not release capacity before native settlement. The outer's own `review.submit`
adapter remains held; independent factory review evidence and head gates still
require the recorded native verdict and the separate human evidence decision.


## M3 run records and native decision requests

The same sealed, default-off manifest supports `run.create`, `run.evidence`,
`run.evidence.request` and `run.advance.request`. `run` carries the exact `id`,
`expectedVersion` and, for writes, a strict existing CreateInput/RecordInput JSON
`payload`. Project/session ownership must agree at every boundary. Claims use
`actor: "outer-orchestrator"`; they are never self-confirmed. Existing immutable
run intent, version checks, source verification and independent exact-head review
gates remain authoritative. Participant snapshots and continuation holds precede
each operation. Final ledger writes revalidate the sealed action after inspection.

`run.evidence` may carry a completion, review, ship or build receipt. Ship and
build receipts go through the same daemon verification as `ao run record` (see
[factory-run-evidence.md](factory-run-evidence.md)): the daemon checks the merge
against GitHub and recomputes build artifact digests itself, so a receipt the
check cannot establish stays unverified with visible blockers. Install receipts
are held for the outer, both when the plan is proposed and at the final ledger
write; a human records installs with `ao run record`. Release, restore and steer
have no outer adapter and stay held, and a manifest still holds at most 16
actions.

A decision request records the existing preview digest and an inert action receipt.
The console opens the existing native run decision dialog for that exact run, with
only evidence and stage controls. The human separately reviews current claims,
owned source and blockers in that native dialog. A changed version needs a fresh
preview. Neither stage changes nor requests start, restore or continue an execution;
feedback, specialist import and monitoring controls are not added to the outer.


## M3 inert coordinator mailbox

The mailbox migration retains immutable mailbox records and separate immutable read
acknowledgements. Each Project holds at most 256 messages, each text at most
8 KiB. The bound refuses additional records when full; it never evicts evidence.
Reads use an exclusive durable sequence and at most 50 records per page. Scope
removal also holds coordinator-local GET/CLI reads, append retries and receipt
responses when retained transitive sources are no longer selected. Content
imports and read acknowledgements record the recipient's conversation and
Project lineage transactionally; a later export from that context cannot drop
removed sources. Denied imports return no content and preserve the original
mailbox records and their transitive source labels for audit.

An outer `mailbox.append`/`mailbox.receipt` plan names an existing eligible
coordinator and exact `mailbox: {id, text}` (receipt omits text). The existing
native plan confirmation shows sender/recipient, content, sources and single-use
action receipts. Participant snapshots and feedback holds precede the atomic
record mutation. A receipt acknowledges only a record, never model acceptance.
A receipt at the outer can acknowledge only a message addressed to its exact
current anchor. It never continues that conversation.

A project coordinator can append inert evidence addressed to the outer and read
or acknowledge its own records using its daemon-issued live scope credential.
`POST /sessions/{sessionId}/mailbox` accepts only `{id,text}`; the daemon derives
all owning identities and conservatively labels incoming provenance unknown.
`POST .../mailbox/{messageId}/receipt` requires the actual recorded recipient.
Anonymous, stale, worker, outer and cross-Project credentials cannot use that
project-local path. The ordinary desktop relay holds these routes; outer mutations
use sealed plans. `ao outer mailbox --project-id ID` reads selected-project pages;
project coordinators use `--session ID` plus `append` or `receipt` subcommands.
The native desktop read channel and console provide the same bounded passive view.

No mailbox producer or read/receipt callback sends, queues, ensures, restores,
wakes a coordinator or outer, or starts child work. Messages remain separate from
Chat queues. A human must request a separate M2 `send` with exact content and target
to deliver any executing turn. Mutations share the default-off M2 gate; disabling
it preserves passive outer history and messages without replay.
