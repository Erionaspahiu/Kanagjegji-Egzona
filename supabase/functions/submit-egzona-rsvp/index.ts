import { loadConfig } from "../_egzona_shared/config.ts";
import { smtpSender } from "../_egzona_shared/email.ts";
import { supabaseStore } from "../_egzona_shared/store.ts";
import { createSubmitHandler } from "./handler.ts";

const config = loadConfig();
if (config.allowedOrigins.size === 0) {
  console.warn("[submit-egzona-rsvp] EGZONA_ALLOWED_ORIGINS is empty: every browser request is refused");
}
console.log(`[submit-egzona-rsvp] EGZONA_EMAIL_ENABLED=${config.emailEnabled}`);

Deno.serve(createSubmitHandler({ config, store: supabaseStore(), sendEmail: smtpSender() }));
