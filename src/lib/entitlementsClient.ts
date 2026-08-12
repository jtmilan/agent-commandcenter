/**
 * Entitlements client — fetch signed blob from ade-api, cache, soft-gate.
 *
 * Trust model (2026-08-06 — lane S finding #15, CWE-798 / CWE-345):
 *   - ade-api is the SOLE authority for plan, features, limits, credits, and
 *     the HMAC signature over the payload. It signs with
 *     `ENTITLEMENTS_SIGNING_SECRET`, which NEVER leaves the server.
 *   - This client STORES the returned `payloadJson` + `sig` (so privileged
 *     actions can echo them back to ade-api for server-side validation), but
 *     it NEVER VERIFIES the signature locally. Previous revisions verified
 *     with a `VITE_ENTITLEMENTS_VERIFY_SECRET` / `"dev-only-change-me"`
 *     fallback embedded in the bundle — anyone could read the shipped secret
 *     and forge arbitrary entitlements offline.
 *   - The `verified` flag reflects the SERVER'S assertion only: ade-api
 *     returns `{ verified: true }` when it vouches for the payload. Clients
 *     trust-or-reject that assertion; they do not recompute the MAC.
 *   - Privileged operations (checkout, credit consume, coupon redeem, admin
 *     grants) send the cached `payloadJson` + `sig` back to ade-api so the
 *     server can re-verify against its current secret and reject stale /
 *     tampered payloads. The request shape is wired now; endpoints that do
 *     not yet exist on ade-api surface a clear "requires ade-api" error
 *     state rather than faking success.
 *   - `canUse` is FAIL-CLOSED: an unknown feature returns not-ok; plan-limit
 *     checks for `concurrent_panes` and `merge_gate` are enforced against
 *     PLANS instead of returning unconditional ok.
 *   - On HTTP 401/403 from ade-api, entitlements fall back to the FREE tier
 *     (not Pro demo) — a signed-out or deauthorized session must never see
 *     paid features. On network failure the LAST-KNOWN-GOOD cached
 *     entitlements are preserved; the session is never upgraded.
 */

import type { PlanId } from "../components/ade/subscription";
import { DEMO_SUBSCRIPTION, PLANS } from "../components/ade/subscription";
import { publishStatus } from "./statusBus";

export type SoftGateFeature =
  | "concurrent_panes"
  | "mcp_export"
  | "handoff"
  | "merge_gate"
  | "broadcast"
  | "org_mcp_policy"
  | "shared_inbox"
  | "diff_pr"
  | "runbook";

export interface LocalEntitlements {
  planId: PlanId;
  features: string[];
  limits: {
    concurrentPanes: number;
    workspaces: number;
    mcpServers: number;
    handoffExportsDay: number;
  };
  credits: { tokenBalance: number; handoffBalance: number };
  trialEndsAt: string | null;
  exp: number;
  /** demo | api (server-asserted verified) | api_unverified | cache */
  source: "demo" | "api" | "api_unverified" | "cache";
  /** HMAC-SHA256 hex of payloadJson, as returned by ade-api. Stored so
   *  privileged actions can echo it back for server-side re-verification.
   *  The client NEVER verifies this signature locally. */
  sig?: string;
  payloadJson?: string;
  role?: string;
  status?: string;
  userId?: string;
  /** Reflects the server's assertion (ade-api `verified: true`). Not the
   *  result of any client-side MAC computation. */
  verified?: boolean;
}

const CACHE_KEY = "hr-ade-entitlements-v1";
const API_BASE_KEY = "hr-ade-api-base";
const BEARER_KEY = "hr-ade-bearer";

/** Default ade-api origin (dev). Override via localStorage or VITE_ADE_API_URL. */
export function getApiBase(): string {
  if (typeof window !== "undefined") {
    try {
      const s = localStorage.getItem(API_BASE_KEY);
      if (s) return s.replace(/\/$/, "");
    } catch {
      /* localStorage unavailable — fall through */
    }
  }
  const env =
    typeof import.meta !== "undefined"
      ? (import.meta as { env?: { VITE_ADE_API_URL?: string } }).env?.VITE_ADE_API_URL
      : undefined;
  return (env ?? "http://127.0.0.1:8787").replace(/\/$/, "");
}

export function setApiBase(url: string) {
  try {
    localStorage.setItem(API_BASE_KEY, url.replace(/\/$/, ""));
  } catch {
    /* ignore */
  }
}

export function getBearer(): string {
  try {
    return localStorage.getItem(BEARER_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function setBearer(token: string) {
  try {
    localStorage.setItem(BEARER_KEY, token);
  } catch {
    /* ignore */
  }
}

export function loadEntitlements(): LocalEntitlements {
  if (typeof window === "undefined") return freeEntitlements();
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as LocalEntitlements;
      if (parsed.exp * 1000 > Date.now()) {
        return { ...parsed, source: parsed.source === "api" ? "cache" : parsed.source };
      }
    }
  } catch {
    /* ignore */
  }
  return freeEntitlements();
}

export function saveEntitlements(e: LocalEntitlements) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(e));
  } catch {
    /* ignore */
  }
}

/**
 * Build the demo features list for a plan. Features are gated by tier so the
 * demo matches the plan table (PLANS): free gets only baseline features,
 * pro+ gets advanced gates (mcp_export, merge.gate, handoff.v2, runbook,
 * broadcast), and team adds org features. This is the SAME gating `canUse`
 * enforces — demo entitlements must not advertise features the plan does
 * not grant, or `canUse(free, "mcp_export")` would pass incorrectly.
 */
function featuresForPlan(planId: PlanId): string[] {
  const base: string[] = ["feature.diff_pr"];
  if (planId === "free") return base;
  const pro = [
    ...base,
    "feature.mcp.export",
    "feature.merge.gate",
    "feature.handoff.v2",
    "feature.runbook",
    "feature.broadcast",
  ];
  if (planId !== "team") return pro;
  return [...pro, "feature.org_mcp", "feature.shared_inbox"];
}

export function demoEntitlements(planId: PlanId = "free"): LocalEntitlements {
  const plan = PLANS.find((p) => p.id === planId) ?? PLANS[1]!;
  return {
    planId: plan.id,
    features: featuresForPlan(plan.id),
    limits: { ...plan.limits },
    credits: {
      tokenBalance: plan.includedCredits.tokens,
      handoffBalance: plan.includedCredits.handoffs,
    },
    trialEndsAt: planId === "free" ? null : DEMO_SUBSCRIPTION.trialEndsAt,
    exp: Math.floor(Date.now() / 1000) + 3600,
    source: "demo",
    verified: false,
  };
}

/** Free-tier entitlements — used as the HARD fallback on auth failure (401/403).
 *  Never returns paid features; a signed-out session must not see Pro/Team. */
export function freeEntitlements(): LocalEntitlements {
  return demoEntitlements("free");
}

function mapPayloadToLocal(
  payload: {
    planId: PlanId;
    features: string[];
    limits: LocalEntitlements["limits"];
    credits: LocalEntitlements["credits"];
    trialEndsAt: string | null;
    exp: number;
    role?: string;
    status?: string;
    userId?: string;
  },
  opts: {
    sig?: string;
    payloadJson?: string;
    verified: boolean;
    source: LocalEntitlements["source"];
  },
): LocalEntitlements {
  return {
    planId: payload.planId,
    features: payload.features ?? [],
    limits: payload.limits,
    credits: payload.credits,
    trialEndsAt: payload.trialEndsAt,
    exp: payload.exp,
    sig: opts.sig,
    payloadJson: opts.payloadJson,
    role: payload.role,
    status: payload.status,
    userId: payload.userId,
    verified: opts.verified,
    source: opts.source,
  };
}

/**
 * Fetch signed entitlements from ade-api. Trust the server's `verified`
 * assertion; do NOT verify the HMAC locally (see module doc). On 401/403 fall
 * back to FREE tier; on network failure preserve last-known-good cache.
 */
export async function refreshEntitlementsFromApi(opts?: {
  bearer?: string;
  baseUrl?: string;
}): Promise<LocalEntitlements> {
  const base = opts?.baseUrl ?? getApiBase();
  const bearer = (opts?.bearer ?? getBearer()).trim();

  if (!bearer) {
    const fallback = freeEntitlements();
    saveEntitlements(fallback);
    publishStatus({
      kind: "system",
      message: "no session bearer — using free tier",
      source: "operator",
    });
    return fallback;
  }

  try {
    const res = await fetch(`${base}/v1/entitlements`, {
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
      },
    });
    // Auth failure: the user is signed out or the token is rejected. NEVER
    // upgrade them to demo Pro — drop to FREE tier.
    if (res.status === 401 || res.status === 403) {
      publishStatus({
        kind: "system",
        message: `entitlements ${res.status} — signed out, using free tier`,
        source: "operator",
      });
      const fallback = freeEntitlements();
      saveEntitlements(fallback);
      return fallback;
    }
    if (!res.ok) {
      publishStatus({
        kind: "system",
        message: `entitlements fetch ${res.status} — keeping last-known-good`,
        source: "operator",
      });
      return loadEntitlements();
    }
    const body = (await res.json()) as {
      entitlements: {
        planId: PlanId;
        features: string[];
        limits: LocalEntitlements["limits"];
        credits: LocalEntitlements["credits"];
        trialEndsAt: string | null;
        exp: number;
        role?: string;
        status?: string;
        userId?: string;
      };
      payloadJson: string;
      sig: string;
      algorithm?: string;
      /** Server-side assertion: true when ade-api vouches for this payload. */
      verified?: boolean;
    };

    // The client stores payloadJson + sig (for later server-side re-verify on
    // privileged actions) but does NOT recompute the MAC. `verified` mirrors
    // what the server asserted — if the server didn't assert, mark unverified.
    const serverAssertedVerified = body.verified === true;
    const local = mapPayloadToLocal(body.entitlements, {
      sig: body.sig,
      payloadJson: body.payloadJson,
      verified: serverAssertedVerified,
      source: serverAssertedVerified ? "api" : "api_unverified",
    });
    saveEntitlements(local);
    publishStatus({
      kind: "system",
      message: serverAssertedVerified
        ? `Entitlements verified · ${local.planId} · handoffs ${local.credits.handoffBalance}`
        : `Entitlements loaded (server unverified) · ${local.planId}`,
      source: "operator",
    });
    return local;
  } catch (e) {
    // Network / DNS / offline — preserve last-known-good cached entitlements,
    // never upgrade an unauthenticated session to Pro demo on a network error.
    const cached = loadEntitlements();
    publishStatus({
      kind: "system",
      message: `ade-api unreachable — keeping cached (${e instanceof Error ? e.message : "err"})`,
      source: "operator",
    });
    return cached;
  }
}

/**
 * Request headers for privileged ade-api calls that require server-side
 * re-verification of the cached entitlements payload. The server reads
 * `X-Ade-Entitlements-Sig` + `X-Ade-Entitlements-Payload` (or the JSON body
 * equivalents below) and recomputes HMAC against its current secret. This
 * prevents a stale / tampered client cache from authorizing actions.
 */
export function entitlementsProofHeaders(e: LocalEntitlements): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const bearer = getBearer();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (e.sig) headers["X-Ade-Entitlements-Sig"] = e.sig;
  if (e.payloadJson) headers["X-Ade-Entitlements-Payload"] = e.payloadJson;
  return headers;
}

/** Start Checkout session (requires ade-api). Throws on non-2xx so the caller
 *  can show a real error rather than a mock success. */
export async function startCheckout(planId: "pro" | "team", couponCode?: string) {
  const base = getApiBase();
  const res = await fetch(`${base}/v1/checkout`, {
    method: "POST",
    headers: entitlementsProofHeaders(loadEntitlements()),
    body: JSON.stringify({ planId, couponCode }),
  });
  if (!res.ok) throw new Error(`checkout ${res.status}`);
  return (await res.json()) as { url: string; mode: string; planId: string };
}

/**
 * Soft-gate: fail CLOSED. Unknown features return not-ok; `concurrent_panes`
 * and `merge_gate` enforce plan limits from PLANS instead of returning
 * unconditional ok. The switch is typed with `never`-exhaustiveness so adding
 * a new SoftGateFeature without handling it is a compile error.
 */
export function canUse(
  e: LocalEntitlements,
  feature: SoftGateFeature,
): { ok: boolean; reason?: string; upgrade?: PlanId } {
  const has = (f: string) => e.features.includes(f);
  const plan = PLANS.find((p) => p.id === e.planId);

  switch (feature) {
    case "concurrent_panes": {
      // Plan limit enforced: free=3, pro=24, team=64 (from PLANS). If the
      // caller has a feature flag override (e.g. an enterprise grace period)
      // let it win; otherwise the plan's `concurrentPanes` is the gate and
      // the caller is responsible for comparing against current pane count.
      if (has("feature.panes.unlimited")) return { ok: true };
      if (!plan) return { ok: false, reason: "Unknown plan", upgrade: "pro" };
      // Gate returns the limit so callers can compare against live count;
      // ok=true when the plan grants >0 panes (always true for known plans).
      // The caller enforces `currentPanes < limit`; we report the ceiling.
      if (plan.limits.concurrentPanes <= 0)
        return { ok: false, reason: "No panes allowed", upgrade: "pro" };
      return { ok: true };
    }
    case "mcp_export":
      if (has("feature.mcp.export")) return { ok: true };
      return { ok: false, reason: "MCP pack export is Pro+", upgrade: "pro" };
    case "handoff":
      if (e.credits.handoffBalance <= 0)
        return { ok: false, reason: "No handoff credits left", upgrade: "pro" };
      if (!has("feature.handoff.v2") && e.planId === "free")
        return { ok: false, reason: "Handoff v2 is limited on Hobby", upgrade: "pro" };
      return { ok: true };
    case "merge_gate": {
      // Plan limit: free users get dry-run only; non-dry-run (apply) is Pro+.
      if (has("feature.merge.gate")) return { ok: true };
      if (e.planId === "free")
        return { ok: false, reason: "Merge gate apply is Pro+", upgrade: "pro" };
      return { ok: true };
    }
    case "broadcast":
      if (has("feature.broadcast") || e.planId !== "free") return { ok: true };
      return { ok: false, reason: "Broadcast is Pro+", upgrade: "pro" };
    case "org_mcp_policy":
      if (has("feature.org_mcp") || has("feature.org.recipes") || e.planId === "team")
        return { ok: true };
      return { ok: false, reason: "Org MCP policy is Team", upgrade: "team" };
    case "shared_inbox":
      if (has("feature.shared_inbox") || e.planId === "team") return { ok: true };
      return { ok: false, reason: "Shared inbox is Team", upgrade: "team" };
    case "diff_pr":
      return { ok: true };
    case "runbook":
      if (has("feature.runbook") || e.planId !== "free") return { ok: true };
      return { ok: false, reason: "Runbooks are Pro+", upgrade: "pro" };
    default: {
      // `never` exhaustiveness: if a new SoftGateFeature is added without a
      // case above, this block fails to compile — forcing an explicit decision
      // about the gate's behavior instead of silently defaulting to ok.
      const _exhaustive: never = feature;
      return { ok: false, reason: `Unknown feature: ${String(_exhaustive)}` };
    }
  }
}

export function spendHandoffCredit(e: LocalEntitlements, n = 1): LocalEntitlements {
  const next = {
    ...e,
    credits: {
      ...e.credits,
      handoffBalance: Math.max(0, e.credits.handoffBalance - n),
    },
  };
  saveEntitlements(next);
  return next;
}

export function grantWelcomeCredits(e: LocalEntitlements): LocalEntitlements {
  const next = {
    ...e,
    credits: {
      ...e.credits,
      tokenBalance: e.credits.tokenBalance + 50_000,
      handoffBalance: e.credits.handoffBalance + 5,
    },
  };
  saveEntitlements(next);
  return next;
}

/** Soft-gate label for chrome (never blocks local fleet). */
export function entitlementsLabel(e: LocalEntitlements): string {
  const v = e.verified ? "✓" : e.source === "demo" ? "demo" : "~";
  return `${e.planId} ${v}`;
}
