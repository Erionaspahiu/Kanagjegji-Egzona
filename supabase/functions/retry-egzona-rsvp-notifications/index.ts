import { loadConfig } from "../_egzona_shared/config.ts";
import { smtpSender } from "../_egzona_shared/email.ts";
import { supabaseStore } from "../_egzona_shared/store.ts";
import { createRetryHandler } from "./handler.ts";

Deno.serve(createRetryHandler({ config: loadConfig(), store: supabaseStore(), sendEmail: smtpSender() }));
