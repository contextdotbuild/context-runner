# App starters and SDK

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

## Publish permissions

The project records its requested permissions in `context-app.json`.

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

## Auth Gate headers

The server verifies `x-context-auth-sig` as hex HMAC-SHA256 with a 32-byte key.
Join the uppercase method, original request target including query and lowercase
host with the values below in order, using one newline between fields.

```text
x-context-user-id
x-context-firm-id
x-context-app-id
x-context-role
x-context-auth-ts
x-context-theme
x-context-delegated-token
x-context-visitor-key
x-context-public-origin
```

## Mobile starter

Use `scaffoldApp` above with `kind: "mobile_app"`. The React Native / Expo project
includes a server-side SDK handler for Sign in with Context and an Exact HTTPS OTA
manifest for both native hosts. See the [mobile setup](../templates/mobile/README.md)
for the customer-specific addresses, app IDs and update verification key.

`checkMobileReleaseReadiness` checks store operator receipts before returning
the five-step handoff. Supply the customer ID, HTTPS privacy policy and both
targets as shown in [MobileRelease](../src/mobile-scaffold.ts). Use an isolated
cloud macOS runner for iOS and Linux for Android. The customer must own both
active accounts. This check does not sign in, submit builds or verify live stores.
