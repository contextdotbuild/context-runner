# Factory

Open-source craft playbooks, risk-calibrated checks, and blind two-model verification for Claude Code, Codex, Gemini, and any ACP coding agent. MIT, no Context account required.

## 60-second quickstart

Start at the root of a trusted Git checkout with a commit, Node.js 22.13 or later and npm.
Before the npm release, use `npx --yes github:contextdotbuild/factory` in place of
`npx @contextbuild/factory`. If you have installed the package, use `factory` directly.

```sh
npx @contextbuild/factory init
npx @contextbuild/factory depth
npx @contextbuild/factory verify
npx @contextbuild/factory review --preview http://127.0.0.1:3000
```

`init` adds missing expectations, a small `factory.json`, an ignore rule for
`.factory/` and an npm `verify:task` script. Your existing scripts and notes stay in place.
Describe three jobs in `EXPECTATIONS.md`, check the generated script and start
your preview at the address you pass to review. Review uses your installed
providers and their accounts. It needs Bubblewrap on Linux or sandbox-exec on macOS.

## Why Factory exists

A builder can write a test that repeats its own mistake. If deleting a saved
search also deletes the underlying records, a green test for “list is empty”
misses the loss. Write down what should survive, then give a fresh reviewer
the same starting point as a user.

1. **Describe the outcome.** In about 30 lines, name the user, setup, first three actions and visible results. Include a way back.
2. **Match checks to risk.** Run `factory depth` for local changes or `factory depth --base main` to see the minimum tier and the rules that matched. Uncommitted and untracked files count too.
3. **Get two independent views.** Run `factory review`. The code reviewer sees the checkout. The use-test reviewer gets the expectations and preview in a fresh directory without a repository mount. Neither gets the other's report.

| Tier | What raises the floor |
| --- | --- |
| 1. Instant | Up to five lines of copy, styles or docs across at most three files |
| 2. Standard | Implementation changes or a larger edit |
| 3. Verified | Routes, schemas, dependencies or target configuration |
| 4. Critical | Protected paths, authentication, billing, wider permissions, migrations, self-updates or multiple targets |

`factory verify` checks Git whitespace and commit attribution and runs
`npm run verify:task`. Include build, typecheck, a render check and tests in that
script for your stack. Verified and critical also require written expectations.
Critical runs the configured mutation command for matching protected paths.
Use `--depth verified` to raise the minimum. A lower request cannot weaken it.
The [library verifier](docs/local-tools.md) checks review evidence separately.

## Six playbooks

Run `factory craft list` for enabled rules and token costs. Read one with
`factory craft show front-door`. Optional `factory craft sync` keeps a short
index inside marked blocks in `AGENTS.md` and `CLAUDE.md`.

| Playbook | When to use it |
| --- | --- |
| [Front door](craft/front-door.md) | Turn a user promise into a short contract and check ten basic rights. |
| [Real walk](craft/real-walk.md) | Reproduce a failure, walk the rendered result and remove test data. |
| [Blind review](craft/blind-review.md) | Separate reviewers and challenge the evidence with [twelve reality probes](craft/probes/reality-probes.md). |
| [Meaning and rules](craft/semantic-vs-deterministic.md) | Separate language judgments from exact checks and permissions. |
| [Bright line](craft/bright-line.md) | Decide when to proceed and when a person needs to choose. |
| [Clean cutover](craft/clean-cutover.md) | Migrate old data, protect secrets and check the installed package. |

### Customize factory.json

```json
{
  "criticalPaths": ["src/billing/**", "src/auth/**"],
  "commands": { "mutation": "npm run mutation" },
  "rules": { "bright-line": false }
}
```

The mutation command gets a JSON array of matching paths in `FACTORY_CRITICAL_PATHS`.
Factory applies [defaults](craft/manifest.json), then the company policy named by
`FACTORY_COMPANY_CONFIG`, then project settings, then task options. Company rules
lock by default. A company can list specific rule IDs in `locked`. Protected
rules cannot be disabled. Paths accumulate and minimum depths only increase.

## Works with the agent you already use

```sh
factory review --provider codex --provider claude --preview http://127.0.0.1:3000
factory review --provider gemini --provider acp:my-reviewer
factory mcp
```

Choose `codex`, `claude`, `gemini`, `agy` or `acp:<command>` for an Agent Client
Protocol executable. With one provider, review runs two fresh sessions and marks
`singleFamilyWarning: true`. Look in `.factory/receipts/<sha>.json` for the actual
families and findings. P0 and P1 findings fail review. P2 is advisory. An absent
or inaccessible preview is unwalked. A single family cannot certify a verified build.

Use the [local MCP tools](docs/local-tools.md) from an editor, or [compare review
costs on a blind holdout](docs/bakeoff.md).

## Optional: Connect to Context

`factory connect codex` or `factory connect claude` starts a background runner.
Review the displayed projects, including nearby repositories, before approving.
Workspace access is the default. Use `factory disconnect` to remove the service.

[Connection and permissions](docs/context-connect.md) · [App SDK and starters](docs/app-sdk.md) · [Updates and recovery](docs/self-update-and-supervisor.md)

[MIT license](LICENSE)
