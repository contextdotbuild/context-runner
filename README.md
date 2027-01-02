# Factory

Open-source software factory runtime for Codex, Claude Code, Gemini, and any ACP coding agent. Run durable background builds across isolated worktrees, scaffold themed web and mobile apps, follow modular engineering craft playbooks, and verify work blind across two model families before a person even opens the preview. MIT, no Context account required.

## What Factory does

Most coding agents are great at writing a first draft in a terminal and fragile at taking work from an idea to shipped software. Factory wraps the coding agent you already use in a complete build system:

- **Durable multi-agent runtime:** Drives Codex (`app-server`), Claude Code, Gemini/Antigravity (ACP), any `acp:<command>` agent, or zero-CLI HTTP models inside detached workers with isolated worktrees, checkpoints, live steering, and safe self-upgrades.
- **App starters and UI kit:** Ships Golden Stack web and mobile starters plus themed UI components and a server-side App SDK so an agent can build a working, authenticated app instead of wiring boilerplate from scratch.
- **Six modular craft playbooks:** Built-in, versioned rules for front-door product thinking, clean data migrations, deterministic vs. AI boundaries, real browser walks, and knowing when to proceed vs. ask a human.
- **Risk-calibrated checks and blind review:** Tiny copy edits check and finish in seconds; new features, auth, billing, and migrations run real browser walks and independent two-family verification so the builder never grades its own homework.
- **Optional team bridge to Context:** Run completely standalone on any repo (or via `factory mcp`), or connect your machine to Context in one command so your whole team can kick off builds, preview work, and approve trade-offs from chat.

## 60-second quickstart

Start at the root of a trusted Git checkout with a commit, Node.js 22.13 or later, and npm.
Before the npm release, use `npx --yes github:contextdotbuild/factory` in place of `npx @contextbuild/factory`. If you have installed the package, use `factory` directly.

```sh
npx @contextbuild/factory init
npx @contextbuild/factory depth
npx @contextbuild/factory verify
npx @contextbuild/factory review --preview http://127.0.0.1:3000
```

`init` adds missing expectations, a small `factory.json`, an ignore rule for `.factory/`, and an npm `verify:task` script. Your existing scripts and notes stay in place.
Describe three user jobs in `EXPECTATIONS.md`, check the generated script, and start your preview at the address you pass to review. Review uses your installed providers and their accounts, isolated with Bubblewrap on Linux or `sandbox-exec` on macOS.

## How a build moves through Factory

1. **Describe the outcome.** In about 30 lines (`EXPECTATIONS.md`), name the user, setup, first three actions, and visible results, including a way back.
2. **Match checks to risk.** Run `factory depth` for local changes or `factory depth --base main` to see the minimum tier and matched rules. Uncommitted and untracked files count too.
3. **Verify before showing a human.** Run `factory verify` and `factory review`. The code reviewer inspects the checkout. The use-test reviewer gets only `EXPECTATIONS.md` and the live preview in a fresh isolated directory with zero repository mount. Neither sees the other's report.

| Tier | What raises the floor |
| --- | --- |
| 1. Instant | Up to five lines of copy, styles, or docs across at most three files |
| 2. Standard | Implementation changes or a larger edit |
| 3. Verified | Routes, schemas, dependencies, or target configuration |
| 4. Critical | Protected paths, authentication, billing, wider permissions, migrations, self-updates, or multiple targets |

`factory verify` checks Git whitespace and commit attribution and runs `npm run verify:task`. Verified and critical builds also require written expectations, and critical runs your configured mutation command on matching protected paths. Use `--depth verified` to raise the minimum; a lower request cannot weaken it. The [local tools guide](docs/local-tools.md) covers standalone library verification and MCP tools.

## Six modular craft playbooks

Run `factory craft list` for enabled rules and token costs. Read one with `factory craft show front-door`. Optional `factory craft sync` keeps a short index inside marked blocks in `AGENTS.md` and `CLAUDE.md`.

| Playbook | What it handles |
| --- | --- |
| [Front door](craft/front-door.md) | Turn a user promise into a short contract and protect ten basic user rights. |
| [Real walk](craft/real-walk.md) | Reproduce a failure, walk the rendered result, and clean up all test data. |
| [Blind review](craft/blind-review.md) | Separate reviewers and challenge the evidence with [twelve reality probes](craft/probes/reality-probes.md). |
| [Meaning and rules](craft/semantic-vs-deterministic.md) | Separate typed language judgments from deterministic math, rules, and permissions. |
| [Bright line](craft/bright-line.md) | Make sensible reversible calls autonomously and ask humans only for real trade-offs. |
| [Clean cutover](craft/clean-cutover.md) | Migrate old data, protect secrets, and verify the installed package. |

### Customize `factory.json`

```json
{
  "criticalPaths": ["src/billing/**", "src/auth/**"],
  "commands": { "mutation": "npm run mutation" },
  "rules": { "bright-line": false }
}
```

The mutation command gets a JSON array of matching paths in `FACTORY_CRITICAL_PATHS`. Factory resolves [defaults](craft/manifest.json), then any company policy named by `FACTORY_COMPANY_CONFIG`, then project settings, then task options. Company rules lock by default unless unlocked, protected rules cannot be disabled, paths accumulate, and minimum depths only increase.

## Works with the agent you already use

```sh
factory review --provider codex --provider claude --preview http://127.0.0.1:3000
factory review --provider gemini --provider acp:my-reviewer
factory mcp
```

Choose `codex`, `claude`, `gemini`, `agy`, or `acp:<command>` for any Agent Client Protocol executable. With one provider, review runs two fresh isolated sessions and marks `singleFamilyWarning: true`. Look in `.factory/receipts/<sha>.json` for actual families and findings. P0 and P1 findings fail review; P2 is advisory.

Explore [local MCP tools and library verification](docs/local-tools.md), [app starters and the App SDK](docs/app-sdk.md), or [blind holdout model comparisons](docs/bakeoff.md).

## Optional: Connect to Context

`factory connect codex` or `factory connect claude` starts a durable background runner linked to your Context workspace. Review the displayed projects, including nearby repositories, before approving. Workspace access is the default, and `factory disconnect` removes the service cleanly.

[Connection and permissions](docs/context-connect.md) · [App SDK and starters](docs/app-sdk.md) · [Updates and recovery](docs/self-update-and-supervisor.md)

[MIT license](LICENSE)
