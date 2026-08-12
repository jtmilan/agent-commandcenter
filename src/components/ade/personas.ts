/**
 * Personas — a VIEW concern only.
 *
 * SECURITY (2026-08-06 — lane S finding #16, CWE-284 / CWE-862):
 *   - A persona is a LOCAL DISPLAY FILTER (which tabs/panels to show, what
 *     copy to render). It is NOT an authorization credential.
 *   - The user's ROLE is derived from the Better Auth session on the server
 *     (see `useCurrentUserState` + `ade-api /me` returning a `role` claim).
 *     Admin actions are gated on that server-asserted role, never on the
 *     persona id. Editing localStorage to say "admin" must not elevate
 *     privileges.
 *   - The previous `bearer` field (a plaintext token the client attached as
 *     `Authorization: Bearer`) has been removed. Fetches that previously
 *     used `persona.bearer` now use the Better Auth session header via
 *     `src/lib/auth/client.ts` (which auto-attaches the session cookie or
 *     preview bearer on every authClient request) or, for ade-api calls,
 *     `getBearer()` from `entitlementsClient.ts` combined with the signed
 *     entitlements proof headers.
 *   - When consuming a persona, treat it as a UI hint — never as proof of
 *     authority. Gate privileged UI on the server-asserted role from
 *     `useCurrentUserState`, and gate privileged ACTIONS on ade-api's
 *     server-side authorization check (which re-verifies the signed
 *     entitlements payload).
 */

export type PersonaId = "admin" | "operator" | "viewer";

export interface Persona {
  id: PersonaId;
  label: string;
  description: string;
  /** Display email shown in the chrome (NOT an identity claim). */
  email: string;
  sections: string[];
}

export const PERSONAS: Persona[] = [
  {
    id: "operator",
    label: "Operator",
    description: "Fleet, MCP, merge gate, self-serve billing",
    email: "jeffry@example.com",
    sections: ["command", "monitoring", "context", "billing", "usage"],
  },
  {
    id: "admin",
    label: "Admin",
    description: "Users, coupons, campaigns, credits, events",
    email: "admin@ade.local",
    sections: ["admin", "billing", "usage", "command"],
  },
  {
    id: "viewer",
    label: "Viewer",
    description: "Read-only entitlements and usage",
    email: "viewer@ade.local",
    sections: ["command", "usage"],
  },
];

export function getPersona(id: PersonaId): Persona {
  return PERSONAS.find((p) => p.id === id) ?? PERSONAS[0]!;
}

const STORAGE_KEY = "hr-ade-persona";

export function loadPersona(): PersonaId {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "admin" || v === "operator" || v === "viewer") return v;
  } catch { /* ignore */ }
  return "operator";
}

export function savePersona(id: PersonaId): void {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch { /* ignore */ }
}
