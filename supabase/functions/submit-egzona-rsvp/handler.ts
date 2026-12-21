// submit-egzona-rsvp: public endpoint for the invitation's RSVP form.
//
// origin check -> JSON/size checks -> validation -> atomic store
// (idempotency + rate limits + duplicate content) -> email notification.
//
// The RSVP is committed before the email is sent. An email failure is
// recorded on the row and retried later (retry-egzona-rsvp-notifications);
// it never fails the guest's request and never creates a second RSVP.
// Reusing a submission_key with different content is refused (409).

import type { Config } from "../_egzona_shared/config.ts";
import type { EmailSender } from "../_egzona_shared/email.ts";
import { clientIp, json, readLimited } from "../_egzona_shared/http.ts";
import { notifyEmail } from "../_egzona_shared/notify.ts";
import type { RsvpStore } from "../_egzona_shared/store.ts";
import { ipHash, LIMITS, payloadHash, validateRsvp } from "../_egzona_shared/validation.ts";

export interface SubmitDeps {
  config: Config;
  store: RsvpStore;
  sendEmail: EmailSender;
}

export function corsHeaders(config: Config, origin: string | null): Record<string, string> {
  const h: Record<string, string> = { Vary: "Origin" };
  if (origin && config.allowedOrigins.has(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "content-type, authorization, apikey, x-client-info";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

export function createSubmitHandler({ config, store, sendEmail }: SubmitDeps) {
  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get("origin")?.replace(/\/+$/, "").toLowerCase() ?? null;
    const cors = corsHeaders(config, origin);
    const originAllowed = origin !== null && config.allowedOrigins.has(origin);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: originAllowed ? 204 : 403, headers: cors });
    }
    if (req.method !== "POST") {
      return json(405, { error: "method_not_allowed" }, { ...cors, Allow: "POST, OPTIONS" });
    }
    if (!originAllowed) return json(403, { error: "origin_not_allowed" }, cors);
    if (!config.rateLimitSalt) {
      console.error("[submit-egzona-rsvp] EGZONA_RATE_LIMIT_SALT is not set; refusing requests");
      return json(503, { error: "not_configured" }, cors);
    }
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return json(415, { error: "unsupported_media_type" }, cors);
    }

    let raw: unknown;
    try {
      const text = await readLimited(req, LIMITS.bodyMaxBytes);
      if (text === null) return json(413, { error: "payload_too_large" }, cors);
      raw = JSON.parse(text);
    } catch {
      return json(400, { error: "invalid_json" }, cors);
    }

    const result = validateRsvp(raw);
    if (!result.ok) return json(400, { error: "validation_failed", fields: result.errors }, cors);
    const input = result.value;

    try {
      const saved = await store.submit(
        input,
        await ipHash(clientIp(req), config.rateLimitSalt),
        await payloadHash(input),
        config.limits,
      );

      if (saved.status === "key_conflict") {
        // The key is already used for a different answer: refuse, store nothing.
        return json(409, { error: "submission_key_conflict" }, cors);
      }
      if (saved.status === "rate_limited") {
        return json(429, { error: "rate_limited" }, { ...cors, "Retry-After": String(config.limits.ipWindowSeconds) });
      }

      // New RSVP, or a retry of one whose email has not gone out yet. The
      // database lease (unique claim token) lets only one worker send at a
      // time; delivery is at-least-once (see _egzona_shared/notify.ts).
      let email: string = "already_sent";
      if (!saved.emailSent && saved.rsvp) {
        email = await notifyEmail(config, store, sendEmail, saved.rsvp);
      }
      console.log(`[submit-egzona-rsvp] ${saved.status} ${saved.rsvp?.id}; email ${email}`);

      return json(200, saved.status === "duplicate" ? { ok: true, duplicate: true } : { ok: true }, cors);
    } catch (e) {
      console.error("[submit-egzona-rsvp] failed:", e instanceof Error ? e.message : e);
      return json(500, { error: "server_error" }, cors);
    }
  };
}
