# Connect a machine to Context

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
For a named endpoint pass a JSON [harness](../src/session.ts) as one argument.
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
approvals. See [the field definitions](../src/checkpoint.ts). The runner owns the
original request, corrections, active worktree, authority and completed
operation IDs. A supplied checkpoint cannot override those fields.

A gateway registration requires `kind` and `adapter` set to `gateway_http`,
a unique `id`, a chat-completions `url`, a pinned `family` and `model`, and an
integer task limit in `budgetMicros`. Provision `FACTORY_GATEWAY_TOKEN` only
in the service environment. The worker reads a settled receipt or the
gateway's routing and cost metadata. It reserves the remaining task budget
before each call and keeps the reservation on an ambiguous response. Configure
a matching upstream spending cap for hard limits within a single request.

The permanent `context-runner` alias accepts the same commands. Existing service
labels, `CONTEXT_RUNNER_HOME` and `~/.context-runner` stay in place. A repository
removal follows both GitHub names through the rename. Use `factory add <dir>`
to explicitly approve a checkout again.

## Execution profiles

The host sets `CONTEXT_RUNNER_PROVISIONED=sandbox` or `cloud_computer` **only when connecting a new isolated computer**. Both select `sandbox_yolo`. The host must already enforce isolation, network policy and credential boundaries. The worker skips interactive CLI permission prompts. Local installations use `local_workspace` unless explicitly connected with full access (`local_yolo`). A task cannot grant itself access. Read-only requests still take precedence.

Set the default with `connect --build-depth quick_change` or `--build-depth verified_build`. A start can supply `options.buildDepth`, and follow-ups inherit that selection.

| Depth | Required evidence |
| --- | --- |
| Quick Change (default) | Build, typecheck and one render check |
| Verified Build | `EXPECTATIONS.md`, build, typecheck, one render, tests and one verification round with two different executing families. At most one repair wave. |

The core passes `CONTEXT_BUILD_DEPTH`, `CONTEXT_BUILD_POLICY` and `CONTEXT_EXECUTION_MODE` to the CLI. A build orchestrator can import `verifyBuild` and pass the checks and execution receipts it collected. Use the actual family and model returned by each execution. Missing receipts or aliases from the same family fail verification. A completed coding turn alone does not certify a build.

`factory toolkit` lists available operator tools on the approved PATH. Only fixed version commands run, with a minimal environment. The JSON contains tool names and numeric versions, or `null` for an unrecognized banner. Workers receive the same inventory in `CONTEXT_VETTED_TOOLS`. Read-only workers receive an empty list. Tool discovery grants no credentials.

## Background service

On macOS the runner uses a LaunchAgent in your signed-in session. On Linux it uses a `systemd --user` service. If the runner reports that lingering is off, run `loginctl enable-linger` to keep it running after logout and start it at boot.

The runner supports one connection per state directory. To run both coding CLIs on one machine, set a different absolute `CONTEXT_RUNNER_HOME` for each connection and its management commands. The default is `~/.context-runner`.

## Manage your connection

Start each command with `npx --yes github:contextdotbuild/factory`.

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

See [service updates and recovery](self-update-and-supervisor.md) for release operations.
