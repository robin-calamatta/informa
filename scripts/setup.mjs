#!/usr/bin/env node
// One-command setup and deploy for Informa.
//   npm run setup         first time: asks a few questions, sets up the database, deploys everything
//   npm run deploy        later: pushes code changes using the answers saved in .setup.json
import { spawn } from "node:child_process";
import { ensurePrices, stripe, STRIPE_API_VERSION } from "../shared/stripe.js";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { vapid as freshVapid } from "./generate-vapid.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SAVED = join(ROOT, ".setup.json");
const DEPLOY_ONLY = process.argv.includes("--deploy-only");
const SB_API = "https://api.supabase.com/v1";

const c = { b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` };
const step = (n, t) => console.log(`\n${c.b(`[${n}]`)} ${c.b(t)}`);
const ok = (t) => console.log(`  ${c.g("✓")} ${t}`);
const warn = (t) => console.log(`  ${c.y("!")} ${t}`);
const fail = (t) => { console.error(`\n${c.r("✗")} ${t}\n`); process.exit(1); };

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
async function ask(q, def = "", { required = true } = {}) {
  for (;;) {
    const a = (await rl.question(`  ${q}${def ? c.d(` [${def}]`) : ""}: `)).trim() || def;
    if (a || !required) return a;
  }
}
const load = () => (existsSync(SAVED) ? JSON.parse(readFileSync(SAVED, "utf8")) : {});
const save = (o) => writeFileSync(SAVED, JSON.stringify(o, null, 2) + "\n", { mode: 0o600 });

/** Runs a command, showing its output, and returns everything it printed. */
function run(cmd, args, { cwd = ROOT, input, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"], shell: process.platform === "win32" });
    let out = "";
    const take = (d) => { out += d; if (!quiet) process.stdout.write(c.d(String(d))); };
    p.stdout.on("data", take); p.stderr.on("data", take);
    if (input !== undefined) { p.stdin.write(input); p.stdin.end(); }
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(Object.assign(new Error(`${cmd} ${args.join(" ")} failed`), { out }))));
  });
}
const wrangler = (args, opts) => run("npx", ["--yes", "wrangler", ...args], opts);

async function sbApi(token, path, init = {}) {
  const res = await fetch(SB_API + path, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase API ${path} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

const TERMS_VERSION = (readFileSync(join(ROOT, "public/config.js"), "utf8").match(/termsVersion:\s*"([^"]+)"/) || [])[1] || "2026-11-20";
const STRIPE_EVENTS = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.payment_failed", "invoice.paid"];

/** Creates the Informa product + prices, the webhook and the customer billing page in Stripe. Safe to re-run. */
async function setupStripe(cfg, appUrl) {
  const env = { STRIPE_SECRET_KEY: cfg.stripeKey, PLATFORM_NAME: cfg.platformName };
  const mode = /_live_/.test(cfg.stripeKey) ? "live" : "test";
  const q = (query) => sbApi(cfg.supabaseToken, `/projects/${cfg.supabaseRef}/database/query`, { method: "POST", body: JSON.stringify({ query }) });
  let pricing = ((await q("select value from public.platform_settings where key = 'pricing'"))[0] || {}).value || {};
  if (typeof pricing === "string") pricing = JSON.parse(pricing);
  if (pricing.stripe_mode !== mode) { delete pricing.prices; delete pricing.product_id; delete pricing.portal_config; }  // test and live objects are separate
  pricing = await ensurePrices(env, pricing);
  pricing.stripe_mode = mode;
  ok(`Prices ready in Stripe (${mode} mode)`);

  if (!pricing.portal_config) {
    const portal = await stripe(env, "POST", "/billing_portal/configurations", {
      business_profile: { headline: `Manage your ${cfg.platformName} subscription`, privacy_policy_url: `${appUrl}/legal/privacy.html`, terms_of_service_url: `${appUrl}/legal/terms.html` },
      features: { payment_method_update: { enabled: true }, invoice_history: { enabled: true }, customer_update: { enabled: true, allowed_updates: ["email", "address", "name", "tax_id"] },
        subscription_cancel: { enabled: true, mode: "at_period_end", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } } },
    });
    pricing.portal_config = portal.id;
  }
  await q(`update public.platform_settings set value = ${sqlString(JSON.stringify(pricing))}::jsonb where key = 'pricing'`);

  const url = `${cfg.workerUrl}/stripe/webhook`;
  const hookKey = `${mode}:${url}:${STRIPE_API_VERSION}`;
  if (cfg.stripeHook && cfg.stripeHook.key === hookKey) {
    try { const h = await stripe(env, "GET", `/webhook_endpoints/${cfg.stripeHook.id}`); if (h.status === "enabled") { ok("Stripe webhook already set up"); return { STRIPE_SECRET_KEY: cfg.stripeKey, STRIPE_WEBHOOK_SECRET: cfg.stripeHook.secret }; } } catch {}
  }
  // Remove an older webhook for this address (e.g. one made for an older API version) so events aren't sent twice.
  if (cfg.stripeHook && cfg.stripeHook.id) { try { await stripe(env, "DELETE", `/webhook_endpoints/${cfg.stripeHook.id}`); } catch {} }
  const hook = await stripe(env, "POST", "/webhook_endpoints", { url, enabled_events: STRIPE_EVENTS, api_version: STRIPE_API_VERSION, description: `${cfg.platformName} billing` });
  cfg.stripeHook = { key: hookKey, id: hook.id, secret: hook.secret };
  ok(`Stripe sends payment updates to ${url}`);
  return { STRIPE_SECRET_KEY: cfg.stripeKey, STRIPE_WEBHOOK_SECRET: hook.secret };
}

async function main() {
  console.log(`\n${c.b("Informa setup")}\n${c.d("Sets up the database (Supabase) and hosting + reminders (Cloudflare). Both are free.")}`);
  if (Number(process.versions.node.split(".")[0]) < 18) fail("Node.js 18 or newer is needed. Get it from nodejs.org.");
  const cfg = load();

  if (!DEPLOY_ONLY || !cfg.supabaseToken) {
    step(1, "Your details");
    cfg.platformName = await ask("App name (shown on the sign-in screen)", cfg.platformName || "Informa");
    cfg.adminEmail = (await ask("Your email (you'll be the platform admin)", cfg.adminEmail || "")).toLowerCase();
    cfg.projectName = await ask("Web address name (becomes NAME.pages.dev)", cfg.projectName || `${cfg.platformName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Math.random().toString(36).slice(2, 6)}`);
    cfg.legalName = await ask("Your legal business name (for the Terms and Privacy Policy)", cfg.legalName || "", { required: false });
    cfg.supportEmail = (await ask("Support email shown to customers", cfg.supportEmail || cfg.adminEmail)).toLowerCase();
    cfg.customDomain = (await ask("Custom domain, if any (e.g. app.yourcompany.com, or blank)", cfg.customDomain || "", { required: false })).replace(/^https?:\/\//, "").replace(/\/$/, "");

    step(2, "Supabase (database + logins)");
    console.log(c.d("  1. Create a free account and a new project at https://supabase.com/dashboard (any region near you)."));
    console.log(c.d("  2. Create an access token at https://supabase.com/dashboard/account/tokens and paste it below."));
    cfg.supabaseToken = await ask("Supabase access token", cfg.supabaseToken || "");

    step(3, "Customer emails (optional, recommended)");
    console.log(c.d("  Free at https://resend.com: 3,000 emails/month. Add and verify a domain you own there first,"));
    console.log(c.d("  then create an API key. Leave blank to skip; you can re-run setup later."));
    cfg.resendKey = await ask("Resend API key", cfg.resendKey || "", { required: false });
    if (cfg.resendKey) cfg.emailFrom = await ask("Send from address (on your verified domain)", cfg.emailFrom || `reminders@${cfg.customDomain ? cfg.customDomain.split(".").slice(-2).join(".") : "yourdomain.com"}`);

    step("3b", "Payments with Stripe (optional)");
    console.log(c.d("  Lets companies pay for Informa by card. In https://dashboard.stripe.com → Developers → API keys,"));
    console.log(c.d("  copy the Secret key. Start with the TEST key (sk_test_…); run setup again later with the live key."));
    console.log(c.d("  Leave blank to skip: companies stay on their trial or free accounts until you add it."));
    cfg.stripeKey = await ask("Stripe secret key", cfg.stripeKey || "", { required: false });
    if (cfg.stripeKey && !/^(sk|rk)_(test|live)_/.test(cfg.stripeKey)) fail("That doesn't look like a Stripe secret key (it starts with sk_test_ or sk_live_).");

    step("3c", "QuickBooks Online sync (optional)");
    console.log(c.d("  Lets companies connect QuickBooks Online so customers and invoices sync automatically."));
    console.log(c.d("  At https://developer.intuit.com → your app → Keys and credentials (Development to test with your sandbox,"));
    console.log(c.d("  Production for real companies), turn on Show credentials and copy them. Leave blank to skip."));
    cfg.qbClientId = await ask("Intuit Client ID", cfg.qbClientId || "", { required: false });
    if (cfg.qbClientId) {
      cfg.qbClientSecret = await ask("Intuit Client secret", cfg.qbClientSecret || "", { required: false });
      const envAns = (await ask("Are these Development (sandbox) or Production keys? Type sandbox or production", cfg.qbEnv || "sandbox")).toLowerCase();
      cfg.qbEnv = envAns.startsWith("p") ? "production" : "sandbox";
      console.log(c.d("  Webhooks page in the same Intuit app → copy the Verifier Token (leave blank if you haven't set up webhooks yet;"));
      console.log(c.d("  syncing still happens nightly and with Sync now, just not instantly)."));
      cfg.qbVerifier = await ask("Intuit webhook Verifier Token", cfg.qbVerifier || "", { required: false });
    }
    save(cfg);
  }

  // ---- Supabase project + keys
  step(4, "Connecting to Supabase");
  const projects = await sbApi(cfg.supabaseToken, "/projects");
  if (!projects.length) fail("No Supabase projects found. Create one at https://supabase.com/dashboard, wait for it to finish starting, then run this again.");
  let project = projects.find((p) => (p.ref || p.id) === cfg.supabaseRef);
  if (!project) {
    if (projects.length === 1) project = projects[0];
    else {
      projects.forEach((p, i) => console.log(`  ${i + 1}. ${p.name} ${c.d(p.ref || p.id)}`));
      project = projects[Number(await ask("Which project number?", "1")) - 1] || projects[0];
    }
  }
  cfg.supabaseRef = project.ref || project.id;
  cfg.supabaseUrl = `https://${cfg.supabaseRef}.supabase.co`;
  const keys = await sbApi(cfg.supabaseToken, `/projects/${cfg.supabaseRef}/api-keys?reveal=true`);
  const pick = (...names) => (keys.find((k) => names.includes(k.name)) || {}).api_key;
  cfg.anonKey = pick("anon") || (keys.find((k) => k.type === "publishable") || {}).api_key;
  cfg.serviceKey = pick("service_role") || (keys.find((k) => k.type === "secret") || {}).api_key;
  if (!cfg.anonKey || !cfg.serviceKey) fail("Couldn't read the project's API keys. Check the access token has access to this project.");
  ok(`Using project "${project.name}" (${cfg.supabaseRef})`);

  step(5, "Setting up the database");
  const schema = readFileSync(join(ROOT, "supabase/schema.sql"), "utf8");
  await sbApi(cfg.supabaseToken, `/projects/${cfg.supabaseRef}/database/query`, { method: "POST", body: JSON.stringify({ query: schema }) });
  ok("Tables, security rules and functions are in place");
  await sbApi(cfg.supabaseToken, `/projects/${cfg.supabaseRef}/database/query`, { method: "POST", body: JSON.stringify({
    query: `insert into public.platform_admin_emails (email) values (${sqlString(cfg.adminEmail)}) on conflict do nothing;
            insert into public.platform_admins (user_id) select id from auth.users where lower(email) = ${sqlString(cfg.adminEmail)} on conflict do nothing;` }) });
  ok(`${cfg.adminEmail} is the platform admin`);
  save(cfg);

  // ---- Cloudflare
  step(6, "Cloudflare (hosting + daily reminders)");
  try { const who = await wrangler(["whoami"], { quiet: true, input: "" }); if (/not authenticated|You are not/i.test(who)) throw new Error(); ok("Signed in to Cloudflare"); }
  catch { console.log(c.d("  A browser window will open. Sign in (or create a free account) and click Allow.")); await wrangler(["login"]); }

  if (!cfg.vapid) cfg.vapid = freshVapid;          // keep the same keys forever, or phones stop getting notifications
  save(cfg);

  await wrangler(["pages", "project", "create", cfg.projectName, "--production-branch", "main"], { quiet: true }).then(() => ok(`Created web project "${cfg.projectName}"`)).catch((e) => {
    if (!/already exists|8000002/i.test(e.out || "")) { console.log(e.out); fail("Couldn't create the Cloudflare Pages project. Try a different web address name."); }
  });

  const writeConfig = (workerUrl) => writeFileSync(join(ROOT, "public/config.js"),
    `// Written by \`npm run setup\`. Safe to be public: the anon key only allows what the database rules permit.\nwindow.APP_CONFIG = ${JSON.stringify({ platformName: cfg.platformName, supabaseUrl: cfg.supabaseUrl, supabaseAnonKey: cfg.anonKey, workerUrl: workerUrl || "", allowSelfSignup: false, legalName: cfg.legalName || "", supportEmail: cfg.supportEmail || cfg.adminEmail || "", termsVersion: TERMS_VERSION }, null, 2)};\n`);
  const deployPages = async () => {
    // New version stamp on every deploy: installed apps see the changed service worker and update themselves.
    const swPath = join(ROOT, "public/sw.js");
    writeFileSync(swPath, readFileSync(swPath, "utf8").replace(/const VERSION = "[^"]*";/, `const VERSION = "informa-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}";`));
    const out = await wrangler(["pages", "deploy", "public", "--project-name", cfg.projectName, "--branch", "main", "--commit-dirty=true"]);
    const m = out.match(/https:\/\/[a-z0-9]+\.([a-z0-9-]+\.pages\.dev)/i);
    if (m) cfg.pagesHost = m[1];
  };

  if (!cfg.pagesHost) { writeConfig(cfg.workerUrl); await deployPages(); save(cfg); }
  const pagesUrl = `https://${cfg.pagesHost || cfg.projectName + ".pages.dev"}`;
  const appUrl = cfg.customDomain ? `https://${cfg.customDomain}` : pagesUrl;
  const origins = [appUrl, pagesUrl, "http://localhost:8788"].filter((v, i, a) => a.indexOf(v) === i);

  // Reminder worker: settings into its config, then deploy, then secrets.
  const wt = join(ROOT, "reminder-worker/wrangler.toml");
  let toml = readFileSync(wt, "utf8").replace(/\[vars\][\s\S]*?(?=\n# Secrets|\n\[|$)/, [
    "[vars]",
    `APP_URL = ${JSON.stringify(appUrl)}`,
    `ALLOWED_ORIGINS = ${JSON.stringify(origins.join(","))}`,
    `PLATFORM_NAME = ${JSON.stringify(cfg.platformName)}`,
    `QB_ENV = ${JSON.stringify(cfg.qbEnv || "sandbox")}`,
    `EMAIL_FROM_ADDRESS = ${JSON.stringify(cfg.resendKey ? cfg.emailFrom : "")}`,
    "",
  ].join("\n"));
  writeFileSync(wt, toml);
  const wout = await wrangler(["deploy"], { cwd: join(ROOT, "reminder-worker") });
  const wm = wout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  if (wm) cfg.workerUrl = wm[0];
  if (!cfg.workerUrl) fail("The reminder service deployed, but its address wasn't shown. Run `npm run deploy` again.");
  let stripeSecrets = {};
  if (cfg.stripeKey) {
    step("6b", "Connecting Stripe");
    stripeSecrets = await setupStripe(cfg, appUrl);
    save(cfg);
  }
  const secretsFile = join(tmpdir(), `informa-secrets-${process.pid}.json`);
  writeFileSync(secretsFile, JSON.stringify({
    SUPABASE_URL: cfg.supabaseUrl, SUPABASE_SERVICE_ROLE_KEY: cfg.serviceKey,
    VAPID_PUBLIC_KEY: cfg.vapid.publicKey, VAPID_PRIVATE_KEY: cfg.vapid.privateKey,
    ...(cfg.resendKey ? { RESEND_API_KEY: cfg.resendKey } : {}),
    ...stripeSecrets,
    ...(cfg.qbClientId && cfg.qbClientSecret ? { QB_CLIENT_ID: cfg.qbClientId, QB_CLIENT_SECRET: cfg.qbClientSecret } : {}),
    ...(cfg.qbVerifier ? { QB_WEBHOOK_VERIFIER: cfg.qbVerifier } : {}),
  }), { mode: 0o600 });
  try { await wrangler(["secret", "bulk", secretsFile], { cwd: join(ROOT, "reminder-worker"), quiet: true }); ok("Reminder service is running (every morning at 7 am Toronto time)"); }
  finally { unlinkSync(secretsFile); }
  save(cfg);

  writeConfig(cfg.workerUrl);
  await deployPages(); save(cfg);
  ok(`App is live at ${pagesUrl}`);

  // ---- Supabase sign-in links + email sending
  step(7, "Finishing sign-in settings");
  const auth = { site_url: appUrl, uri_allow_list: origins.map((o) => o + "/**").join(","), mailer_secure_email_change_enabled: true };
  if (cfg.resendKey) Object.assign(auth, {
    smtp_admin_email: cfg.emailFrom, smtp_host: "smtp.resend.com", smtp_port: "465", smtp_user: "resend", smtp_pass: cfg.resendKey,
    smtp_sender_name: cfg.platformName, rate_limit_email_sent: 60,
  });
  try { await sbApi(cfg.supabaseToken, `/projects/${cfg.supabaseRef}/config/auth`, { method: "PATCH", body: JSON.stringify(auth) }); ok("Sign-up and password-reset links point to your app" + (cfg.resendKey ? ", sent through Resend" : "")); }
  catch (e) { warn(`Couldn't update sign-in settings automatically (${e.message}). In Supabase → Authentication → URL Configuration, set Site URL to ${appUrl}.`); }

  rl.close();
  console.log(`\n${c.g(c.b("All done."))}\n
  ${c.b("Open:")} ${appUrl}${cfg.customDomain ? c.d(`  (until the domain is connected: ${pagesUrl})`) : ""}
  ${c.b("Next:")} Create your account there with ${cfg.adminEmail}. You'll land in Platform admin,
        where you create a company and add its first admin by email.
${cfg.customDomain ? `
  ${c.b("Connect " + cfg.customDomain + ":")}
    1. Cloudflare dashboard → Workers & Pages → ${cfg.projectName} → Custom domains → Set up a domain → ${cfg.customDomain}
    2. Where the domain's DNS is managed (e.g. Namecheap → Domain List → Manage → Advanced DNS), add:
         Type CNAME   Host ${cfg.customDomain.split(".").slice(0, -2).join(".") || "@"}   Value ${cfg.pagesHost || cfg.projectName + ".pages.dev"}
` : ""}${cfg.resendKey ? "" : `
  ${c.y("Customer emails are off.")} Add a Resend key by running ${c.b("npm run setup")} again whenever you're ready.
`}
${cfg.stripeKey ? `  ${c.b("Stripe")} (${/_live_/.test(cfg.stripeKey) ? "live" : "test"} mode): in the Stripe dashboard turn on Settings → Billing → Subscriptions and emails →
    Smart Retries, and the emails for failed payments and upcoming renewals.
` : `  ${c.y("Payments are off.")} Run ${c.b("npm run setup")} again with your Stripe key when you're ready to charge.
`}
${cfg.qbClientId ? `  ${c.b("QuickBooks")} (${cfg.qbEnv}): in your Intuit app, make sure these are set for ${cfg.qbEnv === "production" ? "Production" : "Development"}:
    Redirect URI (Settings):  ${cfg.workerUrl}/qb/callback
    Webhook endpoint (Webhooks, tick Customer, Invoice and SalesReceipt):  ${cfg.workerUrl}/qb/webhook
` : ""}
  Code changes later: ${c.b("npm run deploy")}   ·   Try it locally: ${c.b("npm run dev")}
`);
}

main().catch((e) => { rl.close(); fail(e.message + (e.out ? "\n" + c.d(String(e.out).slice(-1500)) : "")); });
