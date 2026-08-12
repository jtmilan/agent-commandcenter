# Entitlements protocol (desktop ↔ ade-api)

## Blob

```json
{
  "entitlements": {
    "userId": "…",
    "planId": "pro",
    "features": ["feature.handoff.v2", "feature.broadcast", …],
    "limits": { "concurrentPanes": 24, … },
    "credits": { "tokenBalance": 0, "handoffBalance": 200 },
    "trialEndsAt": null,
    "exp": 1710000000,
    "iat": 1709996400
  },
  "payloadJson": "<canonical JSON of entitlements>",
  "sig": "<HMAC-SHA256 hex of payloadJson>",
  "algorithm": "HMAC-SHA256"
}
```

## Trust (desktop)

The client does **not** verify HMAC. ade-api is the sole signer.

1. `GET /v1/entitlements` with a session/dev bearer (never a persona-minted role string)  
2. Store `payloadJson` + `sig` so privileged calls can echo them back  
3. Trust `verified: true` only as a **server assertion**  
4. 401/403 or missing/expired cache → **free** tier, never Pro demo  
5. Network failure → last-known-good cache (no upgrade)  
6. Soft-gate UI from `features[]` + credits + plan limits  

Signing secret: `ENTITLEMENTS_SIGNING_SECRET` lives only on ade-api.  
Do not ship `VITE_ENTITLEMENTS_VERIFY_SECRET` — it was a CWE-798 hole.

## Soft-gates (never brick worktrees)

| Feature key | Gate |
|-------------|------|
| `feature.handoff.v2` + credits | Handoff pack |
| `feature.broadcast` | Broadcast |
| `feature.runbook` | Runbook |
| `feature.mcp.export` | MCP export |
| `feature.org_mcp` / Team | Org MCP policy |
| `feature.shared_inbox` / Team | Shared inbox |
| merge dry-run | Always free |

## Checkout loop

1. `POST /v1/checkout` `{ planId, couponCode? }` → `{ url, sessionId, mode }`  
2. Open `url` in system browser  
3. Stripe webhook (HMAC) → recompute plan  
4. On focus: `GET /v1/entitlements` again  

Mock mode (no Stripe key): checkout applies plan immediately for the bearer user.
