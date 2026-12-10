# Context Runner

Connect Claude Code or Codex to [Context](https://context.build) from a Mac or a Linux machine. Once the runner checks in, you can close the terminal and start or follow up on coding tasks from Context. The runner starts the coding CLI for approved turns.

## Connect

You need a Context account, Git, Node.js 22.13 or later, and Claude Code or Codex installed and signed in. From your project folder, run one of these commands and approve the connection in your browser.

```sh
npx @contextbuild/runner connect claude
npx @contextbuild/runner connect codex
```

The runner connects to `https://app.context.build/mcp/runner` by default. Use `--name <label>` to set the connection name and repeat `--project <dir>` to share several projects. Use `--staging` or `--url <mcp-runner-url>` to choose another endpoint explicitly.

The runner defaults to workspace-write access. Claude Code runs in a sandbox that can edit the project, create a branch and push to GitHub, and cannot read the runner's saved connection. Codex uses workspace-write access with network so it can push. Pass `--full-access` during setup to grant the coding CLI unrestricted access. New Git tasks use a separate worktree. Follow-ups reuse the worktree and coding session.

## Background service

On macOS the runner uses a LaunchAgent in your signed-in session. On Linux it uses a `systemd --user` service. If the runner reports that lingering is off, run `loginctl enable-linger` to keep it running after logout and start it at boot.

The runner supports one connection per state directory. To run both coding CLIs on one machine, set a different absolute `CONTEXT_RUNNER_HOME` for each connection and its management commands. The default is `~/.context-runner`.

## Manage your connection

| Command | What it does |
| --- | --- |
| `npx @contextbuild/runner status` | Show the service state, last Context check-in, and shared projects. |
| `npx @contextbuild/runner add <dir>` | Share another project. `add-project` also works. |
| `npx @contextbuild/runner remove-project <dir>` | Stop sharing a project. You can also switch projects off in Context. |
| `npx @contextbuild/runner logs` | Read recent service messages. |
| `npx @contextbuild/runner disconnect` | Remove the background service and clear local authorization. |

The runner shares selected project names and titles of resumable sessions it starts. On disconnect, it revokes the grant if the server offers an OAuth revocation endpoint. If prompted, finish disconnecting in Context Integrations. Worktrees with local files or commits stay on disk.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Try the GitHub package directly with `npx --yes github:contextdotbuild/context-runner --help`. To exercise service installation and cleanup on Linux, run `node --test test/systemd-proof.mjs` after building. This proof needs a running user systemd manager and the util-linux `script` command.

This repository was authored end to end by Timi's coding agents using Codex `gpt-6.2-sol` at high reasoning, orchestrated by Gemini 4 Neon.
