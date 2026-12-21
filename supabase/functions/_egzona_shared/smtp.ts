// Minimal SMTP client for Deno (implicit TLS, AUTH PLAIN), no dependencies.
// Written for Gmail (smtp.gmail.com:465 + App Password). Supabase Edge
// Functions block outbound ports 25 and 587, so STARTTLS is not used.
//
// The connection is abstracted (SmtpConn) so the protocol can be tested
// without a network; in Deno pass `() => Deno.connectTls({ hostname, port })`.

export interface SmtpConn {
  read(p: Uint8Array): Promise<number | null>;
  write(p: Uint8Array): Promise<number>;
  close(): void;
}

export interface SmtpAuth {
  username: string;
  password: string;
}

export interface MailMessage {
  fromAddress: string;
  fromName?: string;
  /** Envelope recipients: one RCPT TO each. */
  to: string[];
  /** Addresses shown in the To: header (defaults to `to`). */
  headerTo?: string[];
  subject: string;
  text: string;
  html: string;
  messageId: string; // without angle brackets, e.g. rsvp-<uuid>@domain
  date?: Date;
}

export interface RecipientRejection {
  address: string;
  error: string; // e.g. "smtp_rcpt_to_550: 5.1.1 ..."
}

/**
 * ok: the server accepted the message (250 after DATA) for `accepted`
 * recipients; `rejected` ones were refused at RCPT TO and did not get it.
 * not ok: nobody got the message (`rejected` lists RCPT refusals, if any).
 */
export type SmtpResult =
  | { ok: true; response: string; accepted: string[]; rejected: RecipientRejection[] }
  | { ok: false; error: string; rejected: RecipientRejection[] };

export const MAX_RECIPIENTS = 10;

const enc = new TextEncoder();
const ADDRESS = /^[^\s<>@"()]+@[^\s<>@"()]+\.[^\s<>@"()]+$/;

// ---------------------------------------------------------------------------
// MIME helpers
// ---------------------------------------------------------------------------
function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64Lines(text: string): string {
  return base64(enc.encode(text)).replace(/.{1,76}/g, "$&\r\n");
}

/** RFC 2047 encoded-words (UTF-8, base64), each <= 75 chars, folded. */
export function encodeHeaderWord(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7E]*$/.test(clean) && !clean.includes("=?")) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    if (enc.encode(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64(enc.encode(w))}?=`).join("\r\n ");
}

export function buildMime(msg: MailMessage, boundarySeed: string): string {
  const boundary = `=_egzona_rsvp_${boundarySeed.replace(/[^A-Za-z0-9]/g, "")}`;
  const from = msg.fromName
    ? `${encodeHeaderWord(msg.fromName)} <${msg.fromAddress}>`
    : `<${msg.fromAddress}>`;
  const headers = [
    `From: ${from}`,
    `To: ${(msg.headerTo ?? msg.to).map((a) => `<${a}>`).join(", ")}`,
    `Subject: ${encodeHeaderWord(msg.subject)}`,
    `Date: ${(msg.date ?? new Date()).toUTCString()}`,
    `Message-ID: <${msg.messageId.replace(/[<>\s]/g, "")}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  return (
    headers.join("\r\n") + "\r\n\r\n" +
    `--${boundary}\r\n` +
    "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
    base64Lines(msg.text) +
    `--${boundary}\r\n` +
    "Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
    base64Lines(msg.html) +
    `--${boundary}--\r\n`
  );
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------
class SmtpSession {
  private buf = "";
  private readonly dec = new TextDecoder();
  private readonly conn: SmtpConn;
  constructor(conn: SmtpConn) {
    this.conn = conn;
  }

  async send(line: string): Promise<void> {
    const bytes = enc.encode(line);
    let off = 0;
    while (off < bytes.length) off += await this.conn.write(bytes.subarray(off));
  }

  private async readLine(): Promise<string> {
    while (true) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        return line;
      }
      const chunk = new Uint8Array(4096);
      const n = await this.conn.read(chunk);
      if (n === null) throw new Error("smtp_connection_closed");
      this.buf += this.dec.decode(chunk.subarray(0, n), { stream: true });
      if (this.buf.length > 64 * 1024) throw new Error("smtp_response_too_long");
    }
  }

  /** Reads a (possibly multi-line) reply. */
  async reply(step: string): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) break;
      if (!/^\d{3}-/.test(line)) throw new Error(`smtp_bad_reply_${step}`);
    }
    const last = lines[lines.length - 1];
    return { code: Number(last.slice(0, 3)), text: lines.map((l) => l.slice(4)).join(" ").trim() };
  }

  /** Reads a reply and throws unless its code is one of `codes`. */
  async expect(codes: number[], step: string): Promise<string> {
    const { code, text } = await this.reply(step);
    if (!codes.includes(code)) throw new Error(`smtp_${step}_${code}: ${text}`.slice(0, 400));
    return text;
  }
}

function dotStuff(data: string): string {
  return data.replace(/^\./, "..").replace(/\r\n\./g, "\r\n..");
}

export async function sendMail(
  connect: () => Promise<SmtpConn>,
  auth: SmtpAuth,
  msg: MailMessage,
  timeoutMs = 15_000,
): Promise<SmtpResult> {
  const headerTo = msg.headerTo ?? msg.to;
  if (
    !ADDRESS.test(msg.fromAddress) ||
    msg.to.length === 0 || msg.to.length > MAX_RECIPIENTS ||
    !msg.to.every((a) => ADDRESS.test(a)) ||
    !headerTo.every((a) => ADDRESS.test(a)) ||
    new Set(msg.to.map((a) => a.toLowerCase())).size !== msg.to.length
  ) {
    return { ok: false, error: "smtp_invalid_address", rejected: [] };
  }

  let conn: SmtpConn | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dataSent = false;
  let finished = false;
  const rejected: RecipientRejection[] = [];

  const run = async (): Promise<SmtpResult> => {
    const c = await connect();
    if (finished) { try { c.close(); } catch { /* ignore */ } throw new Error("smtp_timeout"); }
    conn = c;
    const s = new SmtpSession(conn);
    await s.expect([220], "greeting");
    await s.send("EHLO egzona-rsvp-edge-function\r\n");
    await s.expect([250], "ehlo");
    const plain = base64(enc.encode(`\u0000${auth.username}\u0000${auth.password}`));
    await s.send(`AUTH PLAIN ${plain}\r\n`);
    await s.expect([235], "auth");
    await s.send(`MAIL FROM:<${msg.fromAddress}>\r\n`);
    await s.expect([250], "mail_from");
    // One RCPT TO per recipient. A refused recipient does not stop the
    // others; it is reported so it can be retried on its own.
    const accepted: string[] = [];
    for (const address of msg.to) {
      await s.send(`RCPT TO:<${address}>\r\n`);
      const { code, text } = await s.reply("rcpt_to");
      if (code === 250 || code === 251) accepted.push(address);
      else rejected.push({ address, error: `smtp_rcpt_to_${code}: ${text}`.slice(0, 300) });
    }
    if (accepted.length === 0) {
      try {
        await s.send("QUIT\r\n");
        await s.expect([221], "quit");
      } catch { /* nothing was sent */ }
      return { ok: false, error: "smtp_all_recipients_rejected", rejected };
    }
    await s.send("DATA\r\n");
    await s.expect([354], "data");
    dataSent = true;
    await s.send(dotStuff(buildMime(msg, crypto.randomUUID())) + ".\r\n");
    // 250 here = the server accepted the message for delivery.
    const response = await s.expect([250], "message");
    try {
      await s.send("QUIT\r\n");
      await s.expect([221], "quit");
    } catch { /* message already accepted */ }
    return { ok: true, response, accepted, rejected };
  };

  const timeout = new Promise<SmtpResult>((resolve) => {
    timer = setTimeout(
      () => resolve({
        ok: false,
        error: dataSent ? "smtp_timeout_after_data (may have been delivered)" : "smtp_timeout",
        rejected,
      }),
      timeoutMs,
    );
  });

  try {
    return await Promise.race([
      run().catch((e): SmtpResult => ({
        ok: false,
        // Never echo credentials: errors only contain server replies/step names.
        error: (e instanceof Error ? e.message : String(e)).slice(0, 400),
        rejected,
      })),
      timeout,
    ]);
  } finally {
    finished = true;
    clearTimeout(timer);
    try { (conn as SmtpConn | null)?.close(); } catch { /* already closed */ }
  }
}
