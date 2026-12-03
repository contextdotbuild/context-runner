# Context Runner

Connect Claude Code or Codex to Context from your project. Once the background service checks in, close the terminal and start or follow up on coding tasks from Context. The runner polls Context over HTTPS and starts the coding CLI only for an approved turn.

## Connect

Install Git, Node.js 22.13 or newer, and a current version of the coding CLI you use. Sign in with the coding CLI's own setup before connecting. The runner uses Claude Code's restricted mode and native sandbox, or Codex's named workspace-write permissions profile. The command-line options were checked with Claude Code 2.1.296 and Codex 0.164.0.

```sh
npx @contextbuild/runner connect claude
# or
npx @contextbuild/runner connect codex
```

Run the command from your Git repository or workspace folder. Use repeatable `--project <dir>` options to set the project list explicitly. `--name <label>` sets the display name. Use `--staging` for Context staging or `--url <mcp-runner-url>` for another HTTPS Context endpoint. An HTTP endpoint on `127.0.0.1` is supported for local testing.

The runner shares the selected projects' names and the titles of resumable sessions it starts. You can remove projects locally or switch them off in Context. New Git tasks use a separate worktree from the project's current commit. Follow-ups use the original worktree and native session. The coding CLI runs with workspace permissions by default. To grant unrestricted access on a connection, use `--full-access` at setup.

The CLI supports one connection per state directory. To run both coding engines on one machine, set a different absolute `CONTEXT_RUNNER_HOME` for each connection and its management commands. The default state directory is `~/.context-runner`.

## Manage the runner

| Command | What it does |
| --- | --- |
| `context-runner status` | Show the service state, last Context check-in and projects. |
| `context-runner add-project <dir>` | Share a project on this connection. |
| `context-runner remove-project <dir>` | Stop sharing a project on this connection. |
| `context-runner logs` | Read recent service messages. |
| `context-runner run --foreground` | Diagnose the runner from a terminal after stopping the background service. |
| `context-runner disconnect` | Stop and remove the background service and clear local authorization. |

On macOS the runner uses a LaunchAgent in the signed-in desktop session. On Linux it uses a `systemd --user` service. If Linux reports that lingering is off, run `loginctl enable-linger` to keep the service available after logout and start it at boot.

Disconnect also revokes the grant when the server advertises an OAuth revocation endpoint. If the CLI asks you to finish disconnecting in Context Integrations, use that screen to remove the server-side connection. Worktrees with local files or commits remain on disk.

If the runner loses contact with a CLI in the middle of a turn, it reports that the turn needs attention. Check the local worktree before trying again. Completed replies are retried from the local journal with their original report ID.

## Development and proof

```sh
npm ci
node ./node_modules/typescript/bin/tsc --noEmit
node ./node_modules/typescript/bin/tsc
node --test test/*.test.mjs
node --test test/systemd-proof.mjs
```

The last command requires a running Linux user systemd manager and the util-linux `script` command. It installs and removes disposable user services against a loopback MCP/OAuth fixture and runs both adapters with disposable native CLI subprocesses. The test prints check-in, restart, session and cleanup receipts. macOS service generation and lifecycle commands are covered in the regular suite.
