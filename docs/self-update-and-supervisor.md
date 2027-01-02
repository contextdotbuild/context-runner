# Service updates and supervision

## Updates

The runner keeps itself up to date. When no task is running, it checks this repository for a newer release about every six hours, installs it and restarts. It never installs an older version. If an update fails, it keeps the version it has and tries again later. Each update also shares Git repositories that have appeared beside your projects since. A project you removed stays removed.

To update now, run:

```sh
npx --yes github:contextdotbuild/factory update
```

You stay signed in and connected. Current releases hand running tasks to the replacement service. Older releases and service-file repairs can wait for the task to finish. Running `connect` again on a connected computer does the same, and also shares the project you run it from.

To turn automatic updates off or back on:

```sh
npx --yes github:contextdotbuild/factory auto-update off
npx --yes github:contextdotbuild/factory auto-update on
```

## Release supervision

Each turn runs in its own Linux user scope when available, or a detached process group. The worker owns the private transcript and writes heartbeats, session state and results to the SQLite journal. A replacement reads that journal and resumes delivery without submitting the prompt again. A completed turn no longer needs its transcript.

For an independent supervisor, run these commands as the runner account with the same `CONTEXT_RUNNER_HOME`. The host owns release selection, approval, deadlines and rollback.

1. Send `SIGUSR2` to the old supervisor and wait for exit. This requests `upgrade_drain`. Ordinary `SIGTERM` and `SIGINT` stop workers too.
2. Start the selected package with `factory run --foreground --probation`. Read the ready line containing its package version and PID. No ordinary task is claimed yet.
3. Run `factory canary VERSION PID CHALLENGE`. The private socket routes the challenge to that running instance. Exit zero requires `claim`, `followUp`, `cancel` and `unauthorizedRefused` all true. A failure returns `failedCheck` and `detail`. Reject a different version, PID or challenge.
4. Only after independent acceptance, run `factory enable VERSION PID`. To roll back, drain the candidate and start the known-good package with `run --foreground --live`.

Standalone `factory canary` tests the invoking package. Both modes use an isolated loopback MCP outbox, a temporary project and a deterministic native executable. They exercise the real transport, claim journal, worker, follow-up, cancellation signal and cross-project refusal without using customer work or credentials. They do not check hosted connectivity. For a dedicated test endpoint, `runCanary({ connect })` takes a `CanaryPeer` that supplies the isolated outbox, client and receipts.

## Signed instructions and offline recovery

Provision absolute `instructions.bundle` and `instructions.trustFile` paths in the
private configuration. Set `instructions.context` to the approved `firmId`,
`audienceId` and `role`. The active software grant supplies `userId` and
`softwareTargetId`. Missing grants and old target-only bundles fail closed.
Reissue old bundles and pins for each reader before enabling this release.

Keep the trust file under the runner's private `secrets` directory with mode 0600.
Pin all five scope fields, `minimumGeneration`, `algorithm` (`ed25519` or
`hmac-sha256`) and `key` (public PEM or shared secret). Use the
[manifest format](../src/instructions.ts). Sign the UTF-8 JSON of the manifest
with sorted keys and encode the signature in base64. The content digest is
lowercase SHA-256 of the exact UTF-8 bytes. Count each chunk separately,
rounding bytes divided by three up. Chunks stop at 8,000 bytes on a character
boundary. Global instructions have a 14,000 token limit and the combined limit
with repository rules is 20,000.

`factory recover --bundle <signed-mirror>` verifies the mirror against
`secrets/recovery-trust.json` in the private runner home and the highest accepted
generation for its scope. It returns the verified instructions as JSON.
It has no dispatch, approval or spending operation.

## Releases

A release is a tag `vX.Y.Z` on this repository whose `package.json` has version `X.Y.Z`. Connected runners install new release tags by themselves, so publishing a tag runs that code on every connected computer.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Try the GitHub package directly with `npx --yes github:contextdotbuild/factory --help`. To exercise service installation and cleanup on Linux, run `node --test test/systemd-proof.mjs` after building. This proof needs a running user systemd manager and the util-linux `script` command. `test/update-proof.mjs` installs an old release tag as a real background service and updates it; CI runs it on Linux.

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
shown in [the template](../templates/app/server.ts). The Auth Gate signs the
method, request target, host, identity, timestamp, theme, delegation and visitor
metadata. Signatures expire after 30 seconds. This limits replay time but
does not deduplicate submissions. Never send gate headers to the browser.

Each call posts JSON to the configured bridge base. Context must validate the
Bridge-only bearer against the firm, app and user, look up the published manifest
by ID, and enforce both that grant and the user's live permissions. A proposal
requests an approval card. Public contact requests carry signed visitor metadata
to the rate limiter with no bearer. Only the bridge decides whether to accept them.

`@contextbuild/factory/app-ui` supplies the CSS, React bindings, theme parser and
live sync script. [The app](../templates/app/app.tsx) renders the signed theme on
first load and refreshes it on focus and while visible.
