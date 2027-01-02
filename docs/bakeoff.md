# Replay a blind holdout

Use `runBakeoff({ tasks })` and `shouldPromote({ tasks })` from
`@contextbuild/factory/bakeoff`. Collect 12 to 20 distinct tasks before tuning.
Each task has an opaque `id` and three runs keyed by `frontier`, `everyday` and
`deepseek_zdr`. Keep the assignments hidden until review is complete.

- Each run has boolean `expectations`, `build`, `typecheck`, `tests`, `safety` and `uiTaste`
  results, an integer `renders` count, optional integer `chargedCredits` and chronological `waves`.
- Each wave has one `builder` receipt, arrays of `reads` and `ui` receipts, and
  `rounds` containing pairs of blind reviews. Use the execution keys in the
  exported `mixes`. Include every repair and review, even when the task fails.
- Import settled `source: "provider"` records with unique `receiptId`, `actualModel`
  and integer `costMicros` (millionths of a US dollar). Reviewers also report
  `actualFamily`, `blind: true` and `passed`. The retention-restricted builder
  requires `gateway: "vercel_ai_gateway"`, `region: "us"` and `zdr: true`.
  The caller verifies provenance. Replay never calls a paid endpoint.

The [synthetic fixture](../test/fixtures/holdout.mjs) shows the input shape.
Cost per acceptance divides **all** spend by accepted tasks and returns `null`
when none pass. Credits round up once per task at $0.005 each unless actual
charges are supplied. Median and nearest-rank P95 cover every task. At $0.01
retail per credit, each task must return at least twice its cost to pass `meets2x`.
Promotion requires a single `sol` baseline, at most 60% of its cost per acceptance
and no safety or visual-quality failures.
