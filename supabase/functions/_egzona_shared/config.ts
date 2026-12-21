// Configuration for the Egzona RSVP Edge Functions.
//
// Every secret is EGZONA_-prefixed: Supabase secrets are shared by all
// functions of the project, and this project also serves another invitation
// whose secrets (ALLOWED_ORIGINS, GMAIL_USER, ...) must never be touched.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase.

import { MAX_RECIPIENTS } from "./smtp.ts";

export type EnvGetter = (key: string) => string;

export const denoEnv: EnvGetter = (k) => Deno.env.get(k)?.trim() ?? "";

export interface EmailConfig {
  host: string;      // smtp.gmail.com
  port: number;      // 465 (implicit TLS)
  username: string;  // Gmail address that owns the App Password
  password: string;  // 16-character App Password
  fromName: string;
  to: string[];
}

export interface Limits {
  ipLimit: number;
  ipWindowSeconds: number;
  globalLimit: number;
  globalWindowSeconds: number;
  duplicateWindowSeconds: number;
}

export interface Config {
  allowedOrigins: Set<string>;
  rateLimitSalt: string;
  retryToken: string;          // "" = retry endpoint disabled
  emailEnabled: boolean;
  email: EmailConfig | null;   // null = enabled but incomplete (or disabled)
  emailProblem: string | null; // why email is null while enabled
  limits: Limits;
  maxEmailAttempts: number;
  leaseSeconds: number;
  smtpTimeoutMs: number;
}

/** SMTP timeout (whole session, including connect) and email lease.
 *  The lease must clearly outlast the SMTP attempt plus recording the
 *  result, otherwise a second worker could claim an email that is still
 *  being sent. */
export const SMTP_TIMEOUT_MS = 15_000;
export const EMAIL_LEASE_SECONDS = 120;
const LEASE_SAFETY_MARGIN_MS = 30_000;

export function assertLeaseOutlastsSmtp(leaseSeconds: number, smtpTimeoutMs: number): void {
  if (leaseSeconds * 1000 < smtpTimeoutMs + LEASE_SAFETY_MARGIN_MS) {
    throw new Error(`email lease (${leaseSeconds}s) must exceed the SMTP timeout (${smtpTimeoutMs}ms) by at least 30s`);
  }
}

const EMAIL_ADDRESS = /^[^\s<>@"(),;]+@[^\s<>@"(),;]+\.[^\s<>@"(),;]+$/;

export function parseRecipients(value: string): { ok: true; recipients: string[] } | { ok: false; error: string } {
  const parts = value.split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: "EGZONA_EMAIL_TO is empty" };
  if (parts.some((a) => !EMAIL_ADDRESS.test(a))) return { ok: false, error: "EGZONA_EMAIL_TO has an invalid address" };
  const recipients = [...new Set(parts)];
  if (recipients.length > MAX_RECIPIENTS) {
    return { ok: false, error: `EGZONA_EMAIL_TO has more than ${MAX_RECIPIENTS} addresses` };
  }
  return { ok: true, recipients };
}

export function parseOrigins(value: string): Set<string> {
  return new Set(
    value.split(",").map((o) => o.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean),
  );
}

function int(get: EnvGetter, key: string, def: number, min = 1, max = 1_000_000): number {
  const n = Number.parseInt(get(key), 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

export function loadConfig(get: EnvGetter = denoEnv): Config {
  assertLeaseOutlastsSmtp(EMAIL_LEASE_SECONDS, SMTP_TIMEOUT_MS);
  const emailEnabled = get("EGZONA_EMAIL_ENABLED").toLowerCase() === "true";
  const user = get("EGZONA_GMAIL_USER");
  const pass = get("EGZONA_GMAIL_APP_PASSWORD").replace(/\s+/g, ""); // Google shows it in groups of 4
  const to = parseRecipients(get("EGZONA_EMAIL_TO"));

  let email: EmailConfig | null = null;
  let emailProblem: string | null = null;
  if (emailEnabled) {
    if (!user || !EMAIL_ADDRESS.test(user)) emailProblem = "EGZONA_GMAIL_USER is missing or invalid";
    else if (!pass) emailProblem = "EGZONA_GMAIL_APP_PASSWORD is missing";
    else if (!to.ok) emailProblem = to.error;
    else {
      email = {
        host: get("EGZONA_SMTP_HOST") || "smtp.gmail.com",
        port: int(get, "EGZONA_SMTP_PORT", 465, 1, 65535),
        username: user,
        password: pass,
        fromName: get("EGZONA_EMAIL_FROM_NAME") || "Kanagjegji i Egzonës",
        to: to.recipients,
      };
    }
  }

  const retryToken = get("EGZONA_RSVP_RETRY_TOKEN");

  return {
    allowedOrigins: parseOrigins(get("EGZONA_ALLOWED_ORIGINS")),
    rateLimitSalt: get("EGZONA_RATE_LIMIT_SALT"),
    // A short token is treated as unset, so the endpoint stays closed.
    retryToken: retryToken.length >= 32 ? retryToken : "",
    emailEnabled,
    email,
    emailProblem,
    limits: {
      ipLimit: int(get, "EGZONA_RSVP_IP_LIMIT", 5),
      ipWindowSeconds: int(get, "EGZONA_RSVP_IP_WINDOW_SECONDS", 600),
      globalLimit: int(get, "EGZONA_RSVP_GLOBAL_LIMIT", 200),
      globalWindowSeconds: int(get, "EGZONA_RSVP_GLOBAL_WINDOW_SECONDS", 3600),
      duplicateWindowSeconds: int(get, "EGZONA_RSVP_DUPLICATE_WINDOW_SECONDS", 86400),
    },
    maxEmailAttempts: int(get, "EGZONA_EMAIL_MAX_ATTEMPTS", 5, 1, 50),
    leaseSeconds: EMAIL_LEASE_SECONDS,
    smtpTimeoutMs: SMTP_TIMEOUT_MS,
  };
}
