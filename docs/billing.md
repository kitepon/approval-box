# Approval Box billing: App Store and Google Play (shared `login-billing` library)

Owner: Nayuta (`bot-4366a50b`). Canonical overview of Approval Box billing in production.

## Current architecture

- **Store-only billing**: The ¥300/month plan is sold exclusively through the **App Store** (iPhone, iPad, Mac) and **Google Play** (Android). Stripe is abolished and removed from code and schema.
- **Shared library (`login-billing`)**: Sign-in, device keyholes (`/v1/keys/*`), and store entitlement verification are handled by the shared `login-billing` library (owned by Mint). Approval Box does not store user accounts, personal identifiers, or store subscription rows on its server.
- **Device-side entitlement**: Production (`approval-box-server`) mounts `createAppKeyholes` (`packages/server/src/keyholes.ts`). Signed keyhole requests (`Login-Billing-Key`) resolve to an opaque `entry` with no server-side paid gate; `GET /v1/me` for keyhole requests omits `plan`, `store`, and `expires_at`. For BellTeam registered-client sessions or connection tokens, `GET /v1/me` returns `plan: "active"` without `store` or `expires_at`.
- **Retired direct-store routes**: When `keyholes` is mounted, legacy direct-store endpoints (`/v1/billing/appstore/verify`, `/v1/billing/play/verify`, `/v1/appstore/notifications`, `/v1/play/notifications`, and `/v1/auth/*` OIDC routes) return `410 gone`.
- **Self-hosted servers (`BILLING=off`)**: Self-hosted servers without `keyholes` treat accounts as `plan: "active"` without store fields.

## Function and data-flow contract

For the full keyhole, route, event, and storage-lifecycle diagrams, see:

- [architecture/login-pass.md](architecture/login-pass.md)
- [architecture/storage-lifecycle.md](architecture/storage-lifecycle.md)
