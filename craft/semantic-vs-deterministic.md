# Separate meaning from enforcement

For open-world language, forbid keyword lists, synonym maps and regexes that guess intent.
Ask a model for a typed choice with an explicit unknown state. Validate the result.
For “move my next visit”, return a known appointment ID or ask for clarification.
A choice never grants permission.

Keep math, wire syntax, exact identity, permissions, secret redaction and state
transitions deterministic. Remove sensitive fields before asking for a decision.
Exercise ambiguous input and invalid structured output.

At Tier 4, run configured mutation checks on touched criticalPaths.
Change a boundary in a disposable copy, such as accepting an expired invitation.
Confirm the intended test fails for that reason. Report surviving mutations and scope.
