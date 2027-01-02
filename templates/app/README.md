# Run the app

Use Node 22.13 or newer. Run `npm install`, then `npm run preview` for a
loopback-only preview on port 8080. Preview uses disposable SQLite data and
never calls Context. The phone control narrows the page to 390 CSS pixels.
For a real viewport check, open the preview at 390 × 844 in the browser.

Run `npm run typecheck` and `npm run build` before `npm start`.
The server listens on PORT (default 8080) behind the Team Server Auth Gate.
Mount writable /data and the app's 32-byte identity file at /run/context/identity.
Set CONTEXT_FIRM_ID, CONTEXT_APP_ID, CONTEXT_MANIFEST_ID and CONTEXT_APP_BRIDGE_URL
from the approved deployment. The last is the full HTTPS bridge base including
/api/app-bridge/v1. Use the same settings on a self-hosted installation.

Edit app.tsx for the page and brand.css for the public site's branding.
The kit folder contains the runtime modules and types used by this export.
Republish permission changes before using them. The bridge checks the approved
manifest and the person's current access on every internal call.
