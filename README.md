# Context Runner

`@contextbuild/factory` provides the execution core. Existing installations keep the `context-runner` command, state directory and connection.

Connect Claude Code or Codex to [Context](https://context.build) from a Mac or a Linux machine. Once the runner checks in, you can close the terminal and start or follow up on coding tasks from Context. The runner starts the coding CLI for approved turns.

## Connect

You need a Context account, Git, Node.js 22.13 or later, and Claude Code or Codex installed and signed in. From your project folder, run one of these commands and approve the connection in your browser.

```sh
npx --yes github:contextdotbuild/context-runner connect claude
npx --yes github:contextdotbuild/context-runner connect codex
```

The runner shares the project you run it from. It also shares the other Git repositories in the same folder, once each, so many copies of one repository count as one project. It names each one with its GitHub repository, so Context can tell which project you mean. It does not do this when the project sits directly in your home folder, and it shares at most 50 projects it finds by itself.

The runner connects to `https://app.context.build/mcp/runner` by default. Use `--name <label>` to set the connection name and repeat `--project <dir>` to share several projects. Use `--staging` or `--url <mcp-runner-url>` to choose another endpoint explicitly.

On a personal computer the runner defaults to workspace-write access. Claude Code runs in a sandbox that can edit the project, create a branch and push to GitHub, and cannot read the runner's saved connection. Codex uses workspace-write access with network so it can push. Pass `--full-access` or `--yolo` during setup to grant the coding CLI unrestricted access. New Git tasks use a separate worktree. Follow-ups reuse the worktree and coding session.

When Context marks a request read-only, the runner first fetches the project's latest code from its remote, then runs the coding CLI so it can only read: Claude Code gets only its file reading tools, and Codex runs in its read-only sandbox with your MCP servers switched off for that run. Nothing is written and nothing goes over the network, even on a runner with full access. When it checks in, the runner tells Context its version and whether its sessions run in a sandbox.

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

Try the GitHub package directly with `npx --yes github:contextdotbuild/context-runner --help`. To exercise service installation and cleanup on Linux, run `node --test test/systemd-proof.mjs` after building. This proof needs a running user systemd manager and the util-linux `script` command. `test/update-proof.mjs` installs an old release tag as a real background service and updates it; CI runs it on macOS and Linux.

## Managed web apps

Generate a TypeScript, React and SQLite project in a new directory. The export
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

| Scope | Internal app | Public website |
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
first load and refreshes it on focus and while visible. To update the palette,
run `node scripts/sync-app-theme.mjs <backoffice-checkout> origin/main`, review
the token diff and refresh the checksum in `test/app-ui.test.mjs`.
