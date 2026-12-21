// Server-side validation and sanitization of an RSVP from the invitation form.
// Pure TypeScript (Web Crypto only), so it is unit-testable anywhere.

export const LIMITS = {
  nameMin: 2,
  nameMax: 80,
  maxGuests: 20,
  messageMax: 450,
  bodyMaxBytes: 8 * 1024,
} as const;

export interface RsvpInput {
  submissionKey: string;
  fullName: string;
  attending: boolean;
  guestCount: number; // 1..20 when attending, 0 when declining
  message: string | null;
}

export type ValidationResult =
  | { ok: true; value: RsvpInput }
  | { ok: false; errors: Record<string, string> };

// Zero-width characters, bidi overrides/isolates, BOM. ZWJ/ZWNJ are kept so
// emoji sequences in messages survive.
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// deno-lint-ignore no-control-regex -- stripping control characters is the point
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;
// deno-lint-ignore no-control-regex -- stripping control characters is the point
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;
// Letters (any script), combining marks, digits, space and punctuation that
// appears in names ("Familja Hoxha", "Arben & Drita", "O'Neil").
const NAME_PATTERN = /^[\p{L}\p{M}\p{N} '’‘.,&()\-]+$/u;
const HAS_LETTER = /\p{L}/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Length in Unicode code points (matches Postgres char_length). */
export function charLength(s: string): number {
  return Array.from(s).length;
}

export function sanitizeLine(input: string): string {
  return input
    .normalize("NFC")
    .replace(INVISIBLE, "")
    .replace(CONTROL, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function sanitizeMultiline(input: string): string {
  return input
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(INVISIBLE, "")
    .replace(CONTROL_EXCEPT_NEWLINE, " ")
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateRsvp(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) return { ok: false, errors: { body: "invalid" } };
  const errors: Record<string, string> = {};

  const key = raw.submission_key;
  if (typeof key !== "string" || !UUID_PATTERN.test(key)) errors.submission_key = "invalid";

  const attending = raw.attending;
  if (typeof attending !== "boolean") errors.attending = "invalid";

  let fullName = "";
  if (typeof raw.full_name !== "string") {
    errors.full_name = "required";
  } else {
    fullName = sanitizeLine(raw.full_name);
    const len = charLength(fullName);
    if (len === 0) errors.full_name = "required";
    else if (len < LIMITS.nameMin) errors.full_name = "too_short";
    else if (len > LIMITS.nameMax) errors.full_name = "too_long";
    else if (!HAS_LETTER.test(fullName) || !NAME_PATTERN.test(fullName)) errors.full_name = "invalid_characters";
  }

  // guest_count: 1..20 when attending; always 0 when declining (whatever was sent).
  let guestCount = 0;
  if (attending === true) {
    const gc = raw.guest_count;
    if (typeof gc !== "number" || !Number.isInteger(gc) || gc < 1 || gc > LIMITS.maxGuests) {
      errors.guest_count = "invalid";
    } else {
      guestCount = gc;
    }
  }

  let message: string | null = null;
  if (raw.message !== undefined && raw.message !== null) {
    if (typeof raw.message !== "string") {
      errors.message = "invalid";
    } else {
      const clean = sanitizeMultiline(raw.message);
      if (charLength(clean) > LIMITS.messageMax) errors.message = "too_long";
      else message = clean || null;
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      submissionKey: (key as string).toLowerCase(),
      fullName,
      attending: attending as boolean,
      guestCount,
      message,
    },
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Content fingerprint used to detect identical re-submissions. */
export function payloadHash(v: RsvpInput): Promise<string> {
  return sha256Hex(JSON.stringify([
    "egzona",
    v.fullName.toLocaleLowerCase("sq"),
    v.attending,
    v.guestCount,
    v.message ?? "",
  ]));
}

/** Salted hash of the client IP, so raw IPs are never stored. */
export function ipHash(ip: string, salt: string): Promise<string> {
  return sha256Hex(`egzona|${salt}|${ip}`);
}
