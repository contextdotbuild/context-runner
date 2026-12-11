# Context Runner

Connect Claude Code or Codex to [Context](https://context.build) from a Mac or a Linux machine. Once the runner checks in, you can close the terminal and start or follow up on coding tasks from Context. The runner starts the coding CLI for approved turns.

## Connect

You need a Context account, Git, Node.js 22.13 or later, and Claude Code or Codex installed and signed in. From your project folder, run one of these commands and approve the connection in your browser.

```sh
npx --yes github:contextdotbuild/context-runner connect claude
npx --yes github:contextdotbuild/context-runner connect codex
```

The runner shares the project you run it from. It also shares the other Git repositories in the same folder, once each, so many copies of one repository count as one project. It names each one with its GitHub repository, so Context can tell which project you mean. It does not do this when the project sits directly in your home folder, and it shares at most 50 projects it finds by itself.

The runner connects to `https://app.context.build/mcp/runner` by default. Use `--name <label>` to set the connection name and repeat `--project <dir>` to share several projects. Use `--staging` or `--url <mcp-runner-url>` to choose another endpoint explicitly.

The runner defaults to workspace-write access. Claude Code runs in a sandbox that can edit the project, create a branch and push to GitHub, and cannot read the runner's saved connection. Codex uses workspace-write access with network so it can push. Pass `--full-access` during setup to grant the coding CLI unrestricted access. New Git tasks use a separate worktree. Follow-ups reuse the worktree and coding session.

When Context marks a request read-only, the runner first fetches the project's latest code from its remote, then runs the coding CLI so it can only read: Claude Code gets only its file reading tools, and Codex runs in its read-only sandbox with your MCP servers switched off for that run. Nothing is written and nothing goes over the network, even on a runner with full access. When it checks in, the runner tells Context its version and whether its sessions run in a sandbox.

## Updates

The runner keeps itself up to date. When no task is running, it checks this repository for a newer release about every six hours, installs it and restarts. It never installs an older version. If an update fails, it keeps the version it has and tries again later. Each update also shares Git repositories that have appeared beside your projects since. A project you removed stays removed.

To update now, run:

```sh
npx --yes github:contextdotbuild/context-runner update
```

You stay signed in and connected. If a task is running, the runner finishes it first. Running `connect` again on a connected computer does the same, and also shares the project you run it from.

To turn automatic updates off or back on:

```sh
npx --yes github:contextdotbuild/context-runner auto-update off
npx --yes github:contextdotbuild/context-runner auto-update on
```

## Background service

On macOS the runner uses a LaunchAgent in your signed-in session. On Linux it uses a `systemd --user` service. If the runner reports that lingering is off, run `loginctl enable-linger` to keep it running after logout and start it at boot.

The runner supports one connection per state directory. To run both coding CLIs on one machine, set a different absolute `CONTEXT_RUNNER_HOME` for each connection and its management commands. The default is `~/.context-runner`.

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

This repository was authored end to end by Timi's coding agents. Codex `gpt-6.2-sol` at high reasoning built the first versions, orchestrated by Gemini 4 Neon. Claude Opus 5.5 at high reasoning built release 0.3.0, planned and reviewed by Claude Fable 5.2.
