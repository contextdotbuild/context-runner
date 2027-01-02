# Context Factory

Write down the expected behaviour, run the project's checks and verify the result
with two independent reviewers. The local workflow needs Node.js 22.13 or later
on macOS or Linux. No Context account is required. [MIT license](LICENSE).

## Start in a trusted project

```sh
npx @contextbuild/factory init
npm run verify:task
npx @contextbuild/factory canary
```

Before the npm release, substitute `npx --yes github:contextdotbuild/context-runner`
for `npx @contextbuild/factory`, or run `npm ci` and use `node dist/cli.js` from a checkout.
Installed packages expose both `factory` and `context-runner`.

1. Run `init`. Fill in `EXPECTATIONS.md` with the starting state, first actions,
   visible results and setup. Existing expectations and verification scripts stay intact.
2. Check the new `verify:task` script before running it. It chains the available
   build, typecheck and test scripts, falling back to `node --test`. Add the checks
   your project needs. An empty suite provides no evidence.
3. Give two reviewers from different executing families the same revision and
   expectations. Keep them blind to the builder and each other's findings.
   After a repair, repeat the checks and obtain fresh reviews.
4. Pass the actual receipts to the library. A successful canary checks the runner
   itself. It never certifies your project.

```js
import { verifyBuild } from "@contextbuild/factory";

const accepted = verifyBuild("verified_build", {
  expectations: true, build: true, tests: true, repairWaves: 0,
  rounds: [[
    { actualFamily: "family-a", actualModel: "revision-a", passed: true },
    { actualFamily: "family-b", actualModel: "revision-b", passed: true },
  ]],
});
```

The values above illustrate the receipt format. Collect them from real executions.
The verifier checks the evidence you supply. It does not commission reviewers.

## Local MCP server

Launch `factory mcp` in the project directory. For a client that launches commands
directly, use this stdio configuration after installing the package.

```json
{
  "mcpServers": {
    "factory": { "command": "factory", "args": ["mcp"] }
  }
}
```

| Tool | Input and effect |
| --- | --- |
| `factory_init` | `{}` adds missing expectations and verification setup in the working directory. |
| `factory_scaffold_app` | `{"name":"Contacts","slug":"contacts","kind":"mobile_app"}` creates a new child directory named by the slug. |
| `factory_verify_manifest` | Pass the parsed `context-app.json` as `manifest` to check permissions. |
| `factory_probe_clis` | `{}` runs fixed version probes on the server's PATH. |
| `factory_canary` | `{}` runs the disposable runner check. |
| `factory_bakeoff_report` | Pass the holdout as `{"tasks":[...]}` for a local comparison. |

Use a trusted PATH. The server accepts no shell commands, credentials or arbitrary
file paths. Only the first two tools write to the project.

## Replay a blind holdout

Use `runBakeoff({ tasks })` and `shouldPromote({ tasks })` from
`@contextbuild/factory/bakeoff`. Collect 12 to 20 distinct tasks before tuning.
Each task has an opaque `id` and three runs keyed by `frontier`, `everyday` and
`deepseek_zdr`. Keep the assignments hidden until review is complete.

- Each run has boolean `expectations`, `build`, `tests`, `safety` and `uiTaste`
  results, optional integer `chargedCredits` and chronological `waves`.
- Each wave has one `builder` receipt, arrays of `reads` and `ui` receipts, and
  `rounds` containing pairs of blind reviews. Use the execution keys in the
  exported `mixes`. Include every repair and review, even when the task fails.
- Import settled `source: "provider"` records with unique `receiptId`, `actualModel`
  and integer `costMicros` (millionths of a US dollar). Reviewers also report
  `actualFamily`, `blind: true` and `passed`. The retention-restricted builder
  requires `gateway: "vercel_ai_gateway"`, `region: "us"` and `zdr: true`.
  The caller verifies provenance. Replay never calls a paid endpoint.

The [synthetic fixture](test/fixtures/holdout.mjs) shows the input shape.
Cost per acceptance divides **all** spend by accepted tasks and returns `null`
when none pass. Credits round up once per task at $0.005 each unless actual
charges are supplied. Median and nearest-rank P95 cover every task. At $0.01
retail per credit, each task must return at least twice its cost to pass `meets2x`.
Promotion requires a single `sol` baseline, at most 60% of its cost per acceptance
and no safety or visual-quality failures.

## Mobile starter

Use `scaffoldApp` below with `kind: "mobile_app"`. The React Native / Expo project
includes a server-side SDK handler for Sign in with Context and an Exact HTTPS OTA
manifest for both native hosts. See the [mobile setup](templates/mobile/README.md)
for the customer-specific addresses, app IDs and update verification key.

`checkMobileReleaseReadiness` checks store operator receipts before returning
the five-step handoff. Supply the customer ID, HTTPS privacy policy and both
targets as shown in [MobileRelease](src/mobile-scaffold.ts). Use an isolated
cloud macOS runner for iOS and Linux for Android. The customer must own both
active accounts. This check does not sign in, submit builds or verify live stores.

## Optional Context Cloud or Self-Hosted connection

Bring your own official coding CLI. Install it and sign in locally, then choose
its identifier from `factory --help`. You also need Git and a Context account.

```sh
factory connect <cli> --build-depth verified_build
factory connect <cli> --url https://context.example.org/mcp/runner
```

The first command uses Context Cloud. The second selects your self-hosted server.
Approve the displayed projects in your browser. The background service then
accepts approved turns and follow-ups even after the terminal closes.

The runner shares the current project and discovers up to 50 adjacent Git
repositories, deduplicated by repository. It skips discovery directly under your
home folder. Use `--name <label>` to label a connection and repeat `--project <dir>`
to name projects. Check the list before approving. The runner defaults to workspace
access. New Git tasks use separate worktrees. Follow-ups reuse the worktree and session.
Read-only requests fetch the current revision before starting a restricted session.

### Registering session providers

A connection keeps its v1 runner identity. Repeat `--harness` to set the complete
local inventory. The first entry is the default. Context can select a registered
ID through `options.providerId` or `options.profile`. An outbox command cannot
supply an executable, endpoint, or wider permissions.

```sh
factory connect codex --harness codex_app_server --harness claude_code
```

Without an inventory the original single-shot CLI remains the default. The
shortcuts are `codex`, `codex_app_server` (both use ID `codex`), `claude_code`,
`claude-agent-acp` (ID `claude_code`), `gemini_acp` and `acp:<executable>`.
For a named endpoint pass a JSON [harness](src/session.ts) as one argument.
ACP and HTTP require host isolation or explicitly granted full access. They
refuse read-only requests. ACP permissions default to denial. A third-party
ACP route without a pinned family cannot receive restricted work.

The detached worker owns the session and polls the private SQLite mailbox.
The supervisor can read progress, steer, answer an open question, stop or
resume, change the queue, and update defaults. A queued correction runs on
the next available turn. Native execution receipts stay in the journal and
are available through the live context section. A CLI that omits model
identity gets an `unknown` model receipt. A checkpoint is context for an
approved continuation. Restarting never reissues the original command.

Starts and messages can include a structured `checkpoint` with locked decisions,
document revisions, reviewed commits, completed and outstanding work, and open
approvals. See [the field definitions](src/checkpoint.ts). The runner owns the
original request, corrections, active worktree, authority and completed
operation IDs. A supplied checkpoint cannot override those fields.

A gateway registration requires `kind` and `adapter` set to `gateway_http`,
a unique `id`, a chat-completions `url`, a pinned `family` and `model`, and an
integer task limit in `budgetMicros`. Provision `FACTORY_GATEWAY_TOKEN` only
in the service environment. The worker reads a settled receipt or the
gateway's routing and cost metadata. It reserves the remaining task budget
before each call and keeps the reservation on an ambiguous response. Configure
a matching upstream spending cap for hard limits within a single request.

### Signed instructions and offline recovery

The private configuration can include `instructions` with absolute `bundle`
and `trustFile` paths. The trusted file pins `firmId`, `audienceId`, `targetId`,
`minimumGeneration`, `algorithm` (`ed25519` or `hmac-sha256`) and `key` (public
PEM or a shared signing secret). Keep trust files under the private runner home’s `secrets` directory.
Use owner-only files with mode 0600. See the [manifest format](src/instructions.ts).
Sign the UTF-8 JSON of its alphabetically sorted keys and encode the signature
in base64. The content digest is lowercase SHA-256 of the exact UTF-8 content.
The signed estimate covers all sources combined and cannot exceed 20,000 tokens.

`factory recover --bundle <signed-mirror>` verifies the mirror against
`secrets/recovery-trust.json` in the private runner home and the highest accepted
generation for its scope. It returns the verified instructions as JSON.
It has no dispatch, approval or spending operation.

## Execution profiles

The host sets `CONTEXT_RUNNER_PROVISIONED=sandbox` or `cloud_computer` **only when connecting a new isolated computer**. Both select `sandbox_yolo`. The host must already enforce isolation, network policy and credential boundaries. The worker skips interactive CLI permission prompts. Local installations use `local_workspace` unless explicitly connected with full access (`local_yolo`). A task cannot grant itself access. Read-only requests still take precedence.

Set the default with `connect --build-depth quick_change` or `--build-depth verified_build`. A start can supply `options.buildDepth`, and follow-ups inherit that selection.

| Depth | Required evidence |
| --- | --- |
| Quick Change (default) | Build, typecheck and one render check |
| Verified Build | `EXPECTATIONS.md`, build, tests and one verification round with two different executing families. At most one repair wave. |

The core passes `CONTEXT_BUILD_DEPTH`, `CONTEXT_BUILD_POLICY` and `CONTEXT_EXECUTION_MODE` to the CLI. A build orchestrator can import `verifyBuild` and pass the checks and execution receipts it collected. Use the actual family and model returned by each execution. Missing receipts or aliases from the same family fail verification. A completed coding turn alone does not certify a build.

`context-runner toolkit` lists available operator tools on the approved PATH. Only fixed version commands run, with a minimal environment. The JSON contains tool names and numeric versions, or `null` for an unrecognized banner. Workers receive the same inventory in `CONTEXT_VETTED_TOOLS`. Read-only workers receive an empty list. Tool discovery grants no credentials.

## Updates

The runner keeps itself up to date. When no task is running, it checks this repository for a newer release about every six hours, installs it and restarts. It never installs an older version. If an update fails, it keeps the version it has and tries again later. Each update also shares Git repositories that have appeared beside your projects since. A project you removed stays removed.

To update now, run:

```sh
npx --yes github:contextdotbuild/context-runner update
```

You stay signed in and connected. Current releases hand running tasks to the replacement service. Older releases and service-file repairs can wait for the task to finish. Running `connect` again on a connected computer does the same, and also shares the project you run it from.

To turn automatic updates off or back on:

```sh
npx --yes github:contextdotbuild/context-runner auto-update off
npx --yes github:contextdotbuild/context-runner auto-update on
```

## Background service

On macOS the runner uses a LaunchAgent in your signed-in session. On Linux it uses a `systemd --user` service. If the runner reports that lingering is off, run `loginctl enable-linger` to keep it running after logout and start it at boot.

The runner supports one connection per state directory. To run both coding CLIs on one machine, set a different absolute `CONTEXT_RUNNER_HOME` for each connection and its management commands. The default is `~/.context-runner`.

## Release supervision

Each turn runs in its own Linux user scope when available, or a detached process group. The worker owns the private transcript and writes heartbeats, session state and results to the SQLite journal. A replacement reads that journal and resumes delivery without submitting the prompt again. A completed turn no longer needs its transcript.

For an independent supervisor, run these commands as the runner account with the same `CONTEXT_RUNNER_HOME`. The host owns release selection, approval, deadlines and rollback.

1. Send `SIGUSR2` to the old supervisor and wait for exit. This requests `upgrade_drain`. Ordinary `SIGTERM` and `SIGINT` stop workers too.
2. Start the selected package with `context-runner run --foreground --probation`. Read the ready line containing its package version and PID. No ordinary task is claimed yet.
3. Run `context-runner canary VERSION PID CHALLENGE`. The private socket routes the challenge to that running instance. Exit zero requires `claim`, `followUp`, `cancel` and `unauthorizedRefused` all true. A failure returns `failedCheck` and `detail`. Reject a different version, PID or challenge.
4. Only after independent acceptance, run `context-runner enable VERSION PID`. To roll back, drain the candidate and start the known-good package with `run --foreground --live`.

Standalone `context-runner canary` tests the invoking package. Both modes use an isolated loopback MCP outbox, a temporary project and a deterministic native executable. They exercise the real transport, claim journal, worker, follow-up, cancellation signal and cross-project refusal without using customer work or credentials. They do not check hosted connectivity. For a dedicated test endpoint, `runCanary({ connect })` takes a `CanaryPeer` that supplies the isolated outbox, client and receipts.

## Manage your connection

Start each command with `npx --yes github:contextdotbuild/context-runner`.

| Command | What it does |
| --- | --- |
| `status` | Show the service state and version, the last Context check-in, and shared projects. |
| `update` | Install the latest version now. |
| `add <dir>` | Share another project. `add-project` also works. |
| `remove-project <dir>` | Stop sharing a project. Updates do not share it, or another copy of it, again. You can also switch projects off in Context. |
| `auto-update <on\|off>` | Turn automatic updates on or off. |
| `logs` | Read recent service messages. |
| `disconnect` | Remove the background service and clear local authorization. |

The runner shares project names, their GitHub repository names, and titles of resumable sessions it starts. On disconnect, it revokes the grant if the server offers an OAuth revocation endpoint. If prompted, finish disconnecting in Context Integrations. Worktrees with local files or commits stay on disk.

## Releases

A release is a tag `vX.Y.Z` on this repository whose `package.json` has version `X.Y.Z`. Connected runners install new release tags by themselves, so publishing a tag runs that code on every connected computer.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Try the GitHub package directly with `npx --yes github:contextdotbuild/context-runner --help`. To exercise service installation and cleanup on Linux, run `node --test test/systemd-proof.mjs` after building. This proof needs a running user systemd manager and the util-linux `script` command. `test/update-proof.mjs` installs an old release tag as a real background service and updates it; CI runs it on Linux.

## App scaffolding

For web apps, generate a TypeScript, React and SQLite project in a new directory. The export
includes the server kit, its types, a permission manifest and a local preview.

```ts
import { scaffoldApp, renderPublishSummary } from "@contextbuild/factory";

const manifest = scaffoldApp({
  directory: "./directory", kind: "internal_app", slug: "directory", name: "Client directory",
});
console.log(renderPublishSummary(manifest));
```

An internal app uses `context_design_system`. A `public_website` uses
`company_brand`. The generated README covers preview, build and hosting.

### Publish permissions

`validateAppManifest` takes parsed JSON. Declare each of these four lists,
using an empty array for no access. Unknown keys and permissions are rejected.

| Scope | Internal or mobile app | Public website |
| --- | --- | --- |
| read | clients, leads, work, library, team | library.public:&lt;pageId&gt; |
| writeInternal | leads.create, work.open, work.update | None |
| proposeApprovals | work.update, approvals.propose | None |
| publicIntake | None | leads.create |

A public page declaration identifies a published Library page for the publisher
to check. It does not unlock the private Library API. The publisher must check
that each named page is still public before serving it.

### Server and UI

Import `createAppClient` from `@contextbuild/factory/app-sdk` on the server.
Pass the original Node request and the trusted deployment configuration as
shown in [the template](templates/app/server.ts). The Auth Gate signs the
method, request target, host, identity, timestamp, theme, delegation and visitor
metadata. Signatures expire after 30 seconds. This limits replay time but
does not deduplicate submissions. Never send gate headers to the browser.

Each call posts JSON to the configured bridge base. Context must validate the
Bridge-only bearer against the firm, app and user, look up the published manifest
by ID, and enforce both that grant and the user's live permissions. A proposal
requests an approval card. Public contact requests carry signed visitor metadata
to the rate limiter with no bearer. Only the bridge decides whether to accept them.

`@contextbuild/factory/app-ui` supplies the CSS, React bindings, theme parser and
live sync script. [The app](templates/app/app.tsx) renders the signed theme on
first load and refreshes it on focus and while visible.
