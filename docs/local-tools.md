# Local tools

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

## Evidence for automation

The package exports `verifyBuild`, `calibrate`, `resolveConfig` and the legacy
`quick_change` and `verified_build` policies. The quick policy corresponds to
standard. The verified policy requires one successful review round with two
known executing families and at most one repair wave. Missing build, typecheck,
render, test or expectations evidence fails. Supply observed values from your
own checks. A successful provider process alone proves none of them.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Try the GitHub package directly with `npx --yes github:contextdotbuild/factory --help`. To exercise service installation and cleanup on Linux, run `node --test test/systemd-proof.mjs` after building. This proof needs a running user systemd manager and the util-linux `script` command. `test/update-proof.mjs` installs an old release tag as a real background service and updates it; CI runs it on Linux.
