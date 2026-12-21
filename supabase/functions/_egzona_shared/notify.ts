// claim -> send -> record for one RSVP email. Used by the first attempt
// (submit-egzona-rsvp) and by retries (retry-egzona-rsvp-notifications).
//
// The claim is an atomic database lease with a unique token: two workers
// never send the same email at once, only the token holder can release the
// lease, and an email is never re-sent after "accepted" was recorded.
//
// Delivery is AT-LEAST-ONCE, not exactly-once. SMTP has no way to make
// "server accepted" and "database recorded" one atomic step: if the result
// cannot be recorded, or the connection dies after DATA, a later retry sends
// another copy. Duplicates are rare and preferred over a lost RSVP email.

import type { Config } from "./config.ts";
import type { EmailSender, StoredRsvp } from "./email.ts";
import type { RsvpStore } from "./store.ts";

/** sent: SMTP accepted it.  failed: attempt made, SMTP refused/errored.
 *  disabled: EGZONA_EMAIL_ENABLED is not "true".
 *  misconfigured: enabled but secrets incomplete (no attempt is used up).
 *  skipped: already sent, being sent by another request, or out of attempts. */
export type EmailOutcome = "sent" | "failed" | "disabled" | "misconfigured" | "skipped";

export async function notifyEmail(
  cfg: Config,
  store: RsvpStore,
  send: EmailSender,
  rsvp: StoredRsvp,
): Promise<EmailOutcome> {
  if (!cfg.emailEnabled) return "disabled";
  if (!cfg.email) {
    console.error(`[egzona-rsvp] email enabled but not configured: ${cfg.emailProblem}`);
    return "misconfigured";
  }
  let token: string | null;
  try {
    token = await store.claimEmail(rsvp.id, cfg.leaseSeconds, cfg.maxEmailAttempts);
    if (!token) return "skipped";
  } catch (e) {
    console.error(`[egzona-rsvp] claim failed for ${rsvp.id}:`, e instanceof Error ? e.message : e);
    return "failed";
  }

  const result = await send(cfg.email, rsvp);
  if (!result.accepted) console.error(`[egzona-rsvp] email failed for ${rsvp.id}: ${result.error}`);

  // Two attempts to record; if both fail the lease expires and a retry may
  // send a second copy (see "at-least-once" above).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const rec = await store.recordEmail(
        rsvp.id,
        token,
        result.accepted,
        result.accepted ? result.providerId : null,
        result.accepted ? result.note : result.error,
      );
      if (!rec.leaseOwned) {
        console.warn(`[egzona-rsvp] lease for ${rsvp.id} had expired and was taken over; result kept only if accepted`);
      }
      break;
    } catch (e) {
      console.error(`[egzona-rsvp] record failed for ${rsvp.id}:`, e instanceof Error ? e.message : e);
    }
  }
  return result.accepted ? "sent" : "failed";
}
