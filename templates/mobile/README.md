# Client directory

Run `npm install`, `npm run verify:task` and `npm start`. Use `npm run build` to export both bundles.

Mount the `directory` handler from `server.mjs` at `/clients` behind the Context Auth Gate.
Supply the server's bridge configuration privately. Approve the read-only manifest and
set `expo.extra.signInUrl` in `app.json` to the gated HTTPS address.
Sign in with Context opens the directory in the system browser. The session stays there.

Replace the example identifiers and update origin before distribution.
`exact.json` is the Exact host manifest for both platforms. Set the public verification
key under `deploy.signing.keys` using the configured key ID. Keep signing keys outside
the project. Bake the manifest into the Exact native hosts before deploying signed updates.
Expo Go and the exported JavaScript bundles alone do not install an Exact update store.
Native changes require new store builds.
