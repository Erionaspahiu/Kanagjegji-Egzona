// retry-egzona-rsvp-notifications: re-sends emails for RSVPs whose first
// notification failed. Not for browsers: it requires
//   Authorization: Bearer <EGZONA_RSVP_RETRY_TOKEN>
// It never inserts RSVPs, and the database lease guarantees an email that was
// accepted once is never sent again.

import type { Config } from "../_egzona_shared/config.ts";
import type { EmailSender } from "../_egzona_shared/email.ts";
import { json, safeEqual } from "../_egzona_shared/http.ts";
import { type EmailOutcome, notifyEmail } from "../_egzona_shared/notify.ts";
import type { RsvpStore } from "../_egzona_shared/store.ts";

export interface RetryDeps {
  config: Config;
  store: RsvpStore;
  sendEmail: EmailSender;
}

const DEFAULT_BATCH = 10;
const MAX_BATCH = 25;

export function createRetryHandler({ config, store, sendEmail }: RetryDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "POST" });
    if (!config.retryToken) {
      console.error("[retry-egzona-rsvp] EGZONA_RSVP_RETRY_TOKEN is not set (min. 32 chars); endpoint disabled");
      return json(503, { error: "not_configured" });
    }
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token || !safeEqual(token, config.retryToken)) return json(401, { error: "unauthorized" });

    if (!config.emailEnabled) return json(409, { error: "email_disabled" });
    if (!config.email) return json(409, { error: "email_not_configured", detail: config.emailProblem });

    let limit = DEFAULT_BATCH;
    try {
      const text = await req.text();
      if (text.length > 1024) return json(413, { error: "payload_too_large" });
      if (text.trim()) {
        const body = JSON.parse(text);
        if (body && Number.isInteger(body.limit)) limit = Math.min(Math.max(body.limit, 1), MAX_BATCH);
      }
    } catch {
      return json(400, { error: "invalid_json" });
    }

    try {
      const pending = await store.pendingEmails(config.maxEmailAttempts, limit);
      const results: Record<EmailOutcome, number> = { sent: 0, failed: 0, disabled: 0, misconfigured: 0, skipped: 0 };
      // One at a time: friendlier to Gmail's sending limits.
      for (const rsvp of pending) {
        results[await notifyEmail(config, store, sendEmail, rsvp)]++;
      }
      console.log(`[retry-egzona-rsvp] processed ${pending.length}: ${JSON.stringify(results)}`);
      return json(200, { ok: true, processed: pending.length, ...results });
    } catch (e) {
      console.error("[retry-egzona-rsvp] failed:", e instanceof Error ? e.message : e);
      return json(500, { error: "server_error" });
    }
  };
}
