// Database access for the Egzona RSVP functions. Every call goes through the
// egzona_rsvp_* SQL functions (supabase/sql/egzona_rsvp_setup.sql), which
// only touch public.egzona_rsvps.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { StoredRsvp } from "./email.ts";
import type { Limits } from "./config.ts";
import type { RsvpInput } from "./validation.ts";

export type SubmitStatus = "created" | "duplicate" | "rate_limited" | "key_conflict";

export interface SubmitResult {
  status: SubmitStatus;
  emailSent: boolean;
  rsvp: StoredRsvp | null; // null when rate_limited
}

export interface RsvpStore {
  submit(input: RsvpInput, ipHash: string, payloadHash: string, limits: Limits): Promise<SubmitResult>;
  /** Returns a unique claim token, or null if the email may not be sent now. */
  claimEmail(rsvpId: string, leaseSeconds: number, maxAttempts: number): Promise<string | null>;
  /** Only the holder of claimToken can release the lease. */
  recordEmail(
    rsvpId: string,
    claimToken: string,
    accepted: boolean,
    providerRef: string | null,
    error: string | null,
  ): Promise<RecordResult>;
  pendingEmails(maxAttempts: number, limit: number): Promise<StoredRsvp[]>;
}

export interface RecordResult {
  emailSent: boolean;
  leaseOwned: boolean; // false = the lease had expired and was taken by another worker
}

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

export function rowToRecordResult(row: Row | undefined): RecordResult {
  return { emailSent: row?.rsvp_email_sent === true, leaseOwned: row?.lease_owned === true };
}

export function rowToSubmitResult(row: Row | undefined): SubmitResult {
  const status = row?.status;
  if (status === "rate_limited" || status === "key_conflict") return { status, emailSent: false, rsvp: null };
  if (status !== "created" && status !== "duplicate") {
    throw new Error(`unexpected egzona_rsvp_submit result: ${JSON.stringify(row)}`);
  }
  return {
    status,
    emailSent: row!.rsvp_email_sent === true,
    rsvp: {
      id: String(row!.rsvp_id),
      createdAt: new Date(row!.rsvp_created_at).toISOString(),
      fullName: row!.rsvp_full_name,
      attending: row!.rsvp_attending,
      guestCount: row!.rsvp_guest_count,
      message: row!.rsvp_message ?? null,
    },
  };
}

export function rowToPending(row: Row): StoredRsvp {
  return {
    id: String(row.rsvp_id),
    createdAt: new Date(row.rsvp_created_at).toISOString(),
    fullName: row.rsvp_full_name,
    attending: row.rsvp_attending,
    guestCount: row.rsvp_guest_count,
    message: row.rsvp_message ?? null,
  };
}

export function submitArgs(input: RsvpInput, ipHash: string, payloadHash: string, limits: Limits) {
  return {
    p_submission_key: input.submissionKey,
    p_ip_hash: ipHash,
    p_payload_hash: payloadHash,
    p_full_name: input.fullName,
    p_attending: input.attending,
    p_guest_count: input.guestCount,
    p_message: input.message,
    p_ip_limit: limits.ipLimit,
    p_ip_window_seconds: limits.ipWindowSeconds,
    p_global_limit: limits.globalLimit,
    p_global_window_seconds: limits.globalWindowSeconds,
    p_duplicate_window_seconds: limits.duplicateWindowSeconds,
  };
}

/** Production store: Supabase service-role client (server-side only). */
export function supabaseStore(): RsvpStore {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const db: SupabaseClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };
  return {
    async submit(input, ip, payload, limits) {
      const data = await rpc("egzona_rsvp_submit", submitArgs(input, ip, payload, limits));
      return rowToSubmitResult(Array.isArray(data) ? data[0] : data);
    },
    async claimEmail(id, lease, max) {
      const token = await rpc("egzona_rsvp_claim_email", {
        p_rsvp_id: id, p_lease_seconds: lease, p_max_attempts: max,
      });
      return typeof token === "string" && token ? token : null;
    },
    async recordEmail(id, token, accepted, ref, error) {
      const data = await rpc("egzona_rsvp_record_email", {
        p_rsvp_id: id, p_claim_token: token, p_accepted: accepted, p_provider_ref: ref, p_error: error,
      });
      return rowToRecordResult(Array.isArray(data) ? data[0] : data);
    },
    async pendingEmails(max, limit) {
      const data = await rpc("egzona_rsvp_pending_emails", { p_max_attempts: max, p_limit: limit });
      return (Array.isArray(data) ? data : []).map(rowToPending);
    },
  };
}
