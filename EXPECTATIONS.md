# Factory execution

## Who and where
A developer connects a laptop or a provisioned computer. A release operator replaces the service during a task.

## Front door
1. Connect an approved project. A personal computer starts with workspace access.
2. Start work, switch the service release and follow up in the same session.
3. Cancel a turn. A request from a different project must leave that turn alone.

## What good looks like
Like a systemd scope, work has a lifetime independent of its supervisor.
The service can go away during a turn. Its replacement reports the result once.
A failed release check identifies the behavior that failed and returns a nonzero exit code.

## Their words
Quick Change checks the build, types and one render.
Verified Build adds written expectations, tests and independent verification.

## Real setup
Use Node 22.13 or later, a private state directory, a user service and the runner MCP endpoint.
Exercise Linux user scopes and the detached process group fallback.
The release check needs a disposable task, a separate workspace and no access to customer work.

## Managed apps
A teammate opens a client directory from Context and sees only clients they can access.
Like the Clients page, it follows their theme and stays readable at 390px.
A visitor can send a contact request without seeing team data or signing in.
Before publishing, the owner checks the permissions and previews realistic, empty and error states.
Live requests go through the Team Server Auth Gate and the configured Context App Data Bridge.

## Standalone factory
A developer starts in a local checkout with no connection or saved credentials.
1. Initialize a checkout twice. Existing scripts, notes and project settings survive.
2. Inspect the proposed depth and run checks. A small edit stays quick and a permission increase stays critical.
3. Review with local tools. Only the code reviewer can see the checkout. A single family is clearly labelled.
Like npm init, preserve existing work. Like other stdio tools, reserve stdout for protocol messages.
Compare the same blind holdout across mixes, including the cost of rejected attempts.
Generate an Expo project for iPhone and Android. Keep sign-in behind the team gate.
Refuse a store handoff without the customer's own account and the right build host.
