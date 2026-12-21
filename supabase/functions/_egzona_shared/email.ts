// The notification email sent to the bride for every RSVP (Albanian).

import { type EmailConfig, SMTP_TIMEOUT_MS } from "./config.ts";
import { sendMail, type SmtpConn } from "./smtp.ts";

export interface StoredRsvp {
  id: string;
  createdAt: string;
  fullName: string;
  attending: boolean;
  guestCount: number;
  message: string | null;
}

export type SendResult =
  | { accepted: true; providerId: string; note: string | null }
  | { accepted: false; error: string };

export type EmailSender = (cfg: EmailConfig, rsvp: StoredRsvp) => Promise<SendResult>;

const TITLE = "Konfirmim i ri për kanagjegjin e Egzonës";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat("sq-AL", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Europe/Belgrade",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function people(n: number): string {
  return n === 1 ? "1 person" : `${n} persona`;
}

export function buildEmail(r: StoredRsvp) {
  const subject = (r.attending
    ? `✅ PO – ${r.fullName} (${people(r.guestCount)})`
    : `❌ JO – ${r.fullName}`).slice(0, 200);
  const rows: [string, string][] = [
    ["Emri", r.fullName],
    ["Përgjigja", r.attending ? "PO, do të vijë" : "JO, nuk mund të vijë"],
    ["Numri i personave", String(r.guestCount)],
    ["Mesazhi për nusen", r.message ?? "—"],
    ["Data e konfirmimit", formatDate(r.createdAt)],
  ];
  const text = `${TITLE}\n\n` + rows.map(([k, v]) => `${k}: ${v}`).join("\n") + `\n\nID: ${r.id}\n`;
  const html =
    `<div style="font-family:Georgia,serif;color:#3a1a1c;max-width:560px">` +
    `<h2 style="font-weight:normal;color:#6b0f1e">${escapeHtml(TITLE)}</h2>` +
    `<table cellpadding="6" style="border-collapse:collapse">` +
    rows.map(([k, v]) =>
      `<tr><td style="vertical-align:top;color:#8a6d4a;white-space:nowrap">${escapeHtml(k)}</td>` +
      `<td style="white-space:pre-wrap">${escapeHtml(v)}</td></tr>`
    ).join("") +
    `</table><p style="color:#a8977f;font-size:12px">ID: ${escapeHtml(r.id)}</p></div>`;
  return { subject, text, html };
}

/** Sends via SMTP. Never throws; never includes credentials in errors.
 *  SMTP gives no exactly-once guarantee: a timeout after DATA ("may have been
 *  delivered") is reported as a failure and may lead to a second copy. */
export function smtpSender(connect?: (cfg: EmailConfig) => Promise<SmtpConn>): EmailSender {
  return async (cfg, r) => {
    try {
      const { subject, text, html } = buildEmail(r);
      const domain = cfg.username.split("@")[1] || "localhost";
      const res = await sendMail(
        () => connect ? connect(cfg) : Deno.connectTls({ hostname: cfg.host, port: cfg.port }),
        { username: cfg.username, password: cfg.password },
        {
          fromAddress: cfg.username,
          fromName: cfg.fromName,
          to: cfg.to,
          subject,
          text,
          html,
          messageId: `egzona-rsvp-${r.id}@${domain}`,
        },
        SMTP_TIMEOUT_MS,
      );
      if (!res.ok) {
        const detail = res.rejected.map((f) => `${f.address}: ${f.error}`).join("; ");
        return { accepted: false, error: (detail ? `${res.error} | ${detail}` : res.error).slice(0, 1000) };
      }
      // Accepted for at least one recipient. Recipients refused at RCPT are
      // noted but not retried, so nobody receives the same email twice.
      const note = res.rejected.length
        ? `partial: ${res.rejected.map((f) => `${f.address}: ${f.error}`).join("; ")}`.slice(0, 1000)
        : null;
      return { accepted: true, providerId: res.response.slice(0, 300), note };
    } catch (e) {
      return { accepted: false, error: (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 500) };
    }
  };
}
