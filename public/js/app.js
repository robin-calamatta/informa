// Informa app: sign-in, company setup, customers, reminders, team and platform admin.
import {
  esc, rid, clone, today, addDays, addMonths, diff, fmt, fmtLong, when, validDate, thisYear, firstName, initials, money,
  telHref, smsHref, mailHref, isIOS, isStandalone, readableOn, BRAND_SWATCHES, fileToLogo, makeAppIcon, icon,
  VISIT_TYPES, EQUIP_TYPES, SOURCES, HEAT, COOL, DEFAULT_SETTINGS, FU_KIND, visitsSorted, lastVisit, maintDue,
  equipAge, openFollowups, season, draft, DRAFT_LABEL, plansOf, planName, calendarItems, VISIT_LABEL, fmtTime, upcomingVisits, bookedTuneUp,
} from "./util.js";
import { supabaseBackend, demoBackend } from "./backend.js";
import { emailStatus, groups, renderEmail, TEMPLATES, TAGS, WHY_LABEL } from "./campaigns.js";
import { readFile, detect, planCustomers, planHistory, guessDateOrder, CUSTOMER_FIELDS, HISTORY_FIELDS } from "./importer.js";

const CFG = window.APP_CONFIG || {};
const PLATFORM = CFG.platformName || "Informa";
const DEMO = new URLSearchParams(location.search).has("demo");
const $ = (s) => document.querySelector(s);
const LS = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const S = {
  be: null, user: null, me: null, orgs: [], org: null, role: null, customers: [], loaded: false,
  screen: "loading", authMode: "signin", authMsg: "", route: "today", q: "", filter: "all",
  sheet: null, wizard: null, status: null, integ: null, team: null, logs: {}, admin: null,
  offline: !navigator.onLine, pushOn: false, outbox: {},
  calMonth: today().slice(0, 7), calDay: today(), calView: "month", calFilter: "all",
  bill: null, billingDone: false, adminTab: "orgs", tour: null, pricing: null, platformEmail: undefined,
};

/* ================================================================ app updates
   Every deploy changes sw.js. We check for a new one when the app opens, comes back online, comes back on
   screen, and every 30 minutes. The new version takes over straight away and the page reloads into it,
   unless someone is part-way through filling something in, in which case it waits until they're done.
   Unsaved changes are safe either way: edits sit in the outbox (saved on the device) until they sync. */
let updatePending = false, lastUpdateCheck = 0, lastSeenMark = 0;
/** Records "last active" for the platform admin's user list (at most every 15 minutes). */
function markSeen(force) {
  if (DEMO || !S.be || !S.me || (!force && Date.now() - lastSeenMark < 15 * 60000)) return;
  lastSeenMark = Date.now(); S.be.touchSeen(S.org ? S.org.id : null).catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") markSeen(); });
function setupUpdates() {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).then((reg) => {
    const check = (force) => { if (!navigator.onLine || (!force && Date.now() - lastUpdateCheck < 60000)) return; lastUpdateCheck = Date.now(); reg.update().catch(() => {}); };
    addEventListener("online", () => check(true));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
    setInterval(() => check(true), 30 * 60000);
  }).catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) { updatePending = true; applyUpdateWhenIdle(); } });
}
const busyEditing = () => !!(S.sheet || document.querySelector(".coach") || (document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)));
function applyUpdateWhenIdle() {
  if (!updatePending) return;
  if (busyEditing() && document.visibilityState === "visible") { setTimeout(applyUpdateWhenIdle, 3000); return; }
  updatePending = false;
  LS.set("inf_updated", 1);
  location.reload();
}

/* ================================================================ boot */
async function boot() {
  if ("serviceWorker" in navigator && !DEMO) setupUpdates();
  const params = new URLSearchParams(location.search);
  if (params.get("invite")) LS.set("inf_invite", params.get("invite"));
  if (params.get("billing") === "done") S.billingDone = true;
  if (params.get("qb")) S.qbReturn = { result: params.get("qb"), msg: params.get("msg") || "" };
  if (!DEMO && !(CFG.supabaseUrl && CFG.supabaseAnonKey)) return showSetupNeeded();
  S.be = DEMO ? demoBackend() : supabaseBackend();
  S.be.onAuth((event) => {
    if (event === "PASSWORD_RECOVERY") { S.screen = "auth"; S.authMode = "newpass"; render(); }
    if (event === "SIGNED_OUT") { S.user = null; S.screen = "auth"; S.authMode = "signin"; render(); }
  });
  window.addEventListener("online", () => { S.offline = false; flush(); refresh(); render(); });
  window.addEventListener("offline", () => { S.offline = true; render(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && S.org) refresh(); });
  window.addEventListener("hashchange", () => { S.route = routeFromHash(); onRoute(); render(); window.scrollTo(0, 0); });
  S.route = routeFromHash();

  let session = null;
  try { session = await S.be.session(); } catch {}
  if (params.has("reset") && session) { S.screen = "auth"; S.authMode = "newpass"; return render(); }
  if (!session) { S.screen = "auth"; return render(); }
  S.user = session.user;
  await afterSignIn();
}

function showSetupNeeded() {
  $("#root").innerHTML = `<div class="login"><div class="card"><div class="login-logo">${logoMark()}<h1>${esc(PLATFORM)}</h1></div>
  <p class="muted">This copy of the app isn't connected to a database yet. Run <code>npm run setup</code> to finish setting it up, or <a href="?demo">try the demo</a>.</p></div></div>`;
}

async function afterSignIn() {
  S.screen = "loading"; render();
  try {
    await S.be.claimInvites().catch(() => 0); // first, so new admins and invitees are recognized right away
    S.me = await S.be.me(S.user); LS.set("inf_me", S.me);
    const tv = CFG.termsVersion;
    if (tv && S.me.termsVersion !== tv) {
      if (LS.get("inf_terms_ok") === tv) { await S.be.acceptTerms(tv).catch(() => {}); S.me.termsVersion = tv; LS.del("inf_terms_ok"); }
      else if (!DEMO) { S.screen = "terms"; return render(); }
    }
    const tok = LS.get("inf_invite");
    if (tok) {
      LS.del("inf_invite");
      try { const orgId = await S.be.acceptInvite(tok); LS.set("inf_last_org", orgId); toast("You've joined the company."); }
      catch (e) { toast(e.message); }
    }
    S.orgs = await S.be.myOrgs(S.me.id); LS.set("inf_orgs", S.orgs);
  } catch (e) {
    // Offline: carry on with what this phone saved last time.
    S.me = S.me || LS.get("inf_me"); S.orgs = LS.get("inf_orgs", []);
    if (!S.me) { S.screen = "auth"; S.authMsg = e.message; return render(); }
    S.offline = true;
  }
  if (location.search && !DEMO) history.replaceState(null, "", location.pathname + location.hash);
  if (!S.orgs.length) {
    if (S.me && S.me.isAdmin) { S.org = null; S.screen = "app"; if (!DEMO) S.be.status().then((x) => (S.status = x)).catch(() => {}); applyBrand(null); location.hash = "admin"; S.route = "admin"; loadAdmin(); return render(); }
    S.screen = "noorg"; return render();
  }
  const last = LS.get("inf_last_org");
  await openOrg(S.orgs.find((o) => o.id === last) || S.orgs[0]);
}

async function openOrg(org) {
  S.org = org; S.role = org.role; S.customers = []; S.loaded = false; S.team = null; S.integ = null; S.logs = {};
  LS.set("inf_last_org", org.id);
  S.outbox = LS.get("inf_outbox_" + org.id, {});
  applyBrand(org);
  S.bill = LS.get("inf_bill_" + org.id);
  loadBilling();
  if (S.bill && S.bill.state === "disabled" && !isPlatformAdmin()) { S.screen = "disabled"; return render(); }
  if (!org.onboarded && canAdmin()) { startWizard(); return; }
  S.screen = "app";
  const cached = LS.get("inf_cache_" + org.id);
  if (cached) { S.customers = cached; S.loaded = true; }
  else if (DEMO && org.id === "o_green") { /* loads below */ }
  render();
  if (LS.get("inf_updated")) { LS.del("inf_updated"); toast(`${PLATFORM} was updated to the latest version`); }
  markSeen(true);
  await refresh(true);
  checkPush();
  loadIntegrations();
  maybeStartTour();
  if (S.qbReturn) {
    const r = S.qbReturn; S.qbReturn = null;
    toast(r.result === "connected" ? "QuickBooks connected. Bringing in your customers and invoices…" : r.result === "cancelled" ? "QuickBooks wasn't connected." : `QuickBooks couldn't connect${r.msg ? `: ${r.msg}` : "."}`);
    if (r.result === "connected") loadQb(true);
  }
  if (S.billingDone) { S.billingDone = false; toast("Thanks! Finishing up your subscription…"); for (let i = 0; i < 6; i++) { await new Promise((res) => setTimeout(res, 2500)); await loadBilling(); if (S.bill && S.bill.subscribed) { toast("You're subscribed. Thank you!"); break; } } }
  if (!DEMO) S.be.status().then((s) => { S.status = s; render(); }).catch(() => {});
}

async function refresh(force) {
  if (!S.org || S.screen !== "app") return;
  if (!force && Object.keys(S.outbox).length) return flush();
  try {
    const list = await S.be.customers(S.org.id);
    // Keep local edits that haven't reached the server yet.
    for (const id of Object.keys(S.outbox)) {
      const item = S.outbox[id]; const i = list.findIndex((c) => c.id === id);
      if (item.op === "del") { if (i >= 0) list.splice(i, 1); }
      else if (i >= 0) list[i] = { ...item.c, _v: list[i]._v }; else list.push(item.c);
    }
    S.customers = list; S.loaded = true; S.offline = false; saveCache();
    if (S.sheet && S.sheet.cid && !byId(S.sheet.cid)) S.sheet = null;
    render(!!S.sheet);
    flush();
  } catch (e) {
    if (isNetwork(e)) { S.offline = true; S.loaded = true; render(!!S.sheet); }
    else toast(e.message);
  }
}

const isNetwork = (e) => /offline|fetch|network|load failed/i.test(String(e && e.message));
const saveCache = () => S.org && LS.set("inf_cache_" + S.org.id, S.customers);
const saveOutbox = () => S.org && LS.set("inf_outbox_" + S.org.id, S.outbox);
const canAdmin = () => S.role === "admin" || (S.me && S.me.isAdmin);
const isPlatformAdmin = () => !!(S.me && S.me.isAdmin);
/** Changes are allowed while free, on trial, paid, or in the grace period after a failed payment. */
const writable = () => isPlatformAdmin() || !S.bill || ["free", "trial", "active", "grace"].includes(S.bill.state);
const canEdit = () => isPlatformAdmin() || (["admin", "tech"].includes(S.role) && writable());
const ROLE_NAME = { admin: "Admin", tech: "Technician", viewer: "View only" };
const ROLE_HELP = { admin: "Everything, including company settings and the team", tech: "Add and edit customers, jobs and to-dos", viewer: "See customers and contact them, but can't change anything" };
const roleSeg = (name, current) => `<div class="role-pick">${["admin", "tech", "viewer"].map((v) => `<label class="role-opt"><input type="radio" name="${name}" value="${v}" ${v === current ? "checked" : ""}><span><strong>${ROLE_NAME[v]}</strong><br><span class="d">${ROLE_HELP[v]}</span></span></label>`).join("")}</div>`;
// Actions that change customer data; view-only members can't use them.
const EDIT_ACTS = new Set(["newcust", "editcust", "delcust", "addeq", "editeq", "deleq", "visit", "editvisit", "delvisit", "addfu", "fudone", "joinplan", "changeplan", "endplan", "book", "editappt", "apptdone", "delappt", "editdue", "due-clear"]);
const plans = () => plansOf(S.org);
const plansLabel = () => (plans().length === 1 ? plans()[0].name : "Maintenance plans");
const canText = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const emailReady = () => DEMO || !!(S.integ && S.integ.gmail) || !!(S.status && S.status.channels && S.status.channels.email);
const settings = () => ({ ...DEFAULT_SETTINGS, ...((S.org && S.org.settings) || {}) });
const byId = (id) => S.customers.find((c) => c.id === id);

/* ================================================================ saving (works offline) */
let flushing = false;
async function flush() {
  if (flushing || !S.org) return;
  flushing = true;
  const orgId = S.org.id;
  try {
    let progress = true;
    while (progress && Object.keys(S.outbox).length) {
      progress = false;
      for (const id of Object.keys(S.outbox)) {
        const item = S.outbox[id];
        try {
          if (item.op === "del") await S.be.deleteCustomer(orgId, id);
          else {
            const cur = byId(id);
            const payload = { ...item.c, _v: cur ? cur._v : item.c._v };
            const r = await S.be.saveCustomer(orgId, payload);
            if (r.conflict) {
              if (S.outbox[id] === item) delete S.outbox[id];
              toast(`${item.c.name} was just updated somewhere else (maybe an automatic reminder). Showing the latest. Please redo your last change.`);
              saveOutbox(); flushing = false; return refresh(true);
            }
            if (cur) cur._v = r._v;
            if (S.outbox[id] && S.outbox[id] !== item) S.outbox[id].c._v = r._v;
          }
          if (S.outbox[id] === item) delete S.outbox[id];
          progress = true;
        } catch (e) {
          if (isNetwork(e)) { S.offline = true; progress = false; break; }
          toast("Couldn't save: " + e.message);
          if (S.outbox[id] === item) delete S.outbox[id];
        }
      }
    }
    if (!Object.keys(S.outbox).length) S.offline = !navigator.onLine;
  } finally {
    flushing = false; saveOutbox(); saveCache(); renderTop();
  }
}
function save(c) {
  const i = S.customers.findIndex((x) => x.id === c.id);
  if (i >= 0) S.customers[i] = c; else S.customers.push(c);
  S.outbox[c.id] = { op: "put", c: clone(c) };
  saveOutbox(); saveCache(); render(); flush();
}
function edit(id, fn) { const c = byId(id); if (!c) return; const n = clone(c); fn(n); save(n); }
function removeCustomer(id) {
  S.customers = S.customers.filter((c) => c.id !== id);
  S.outbox[id] = { op: "del" }; saveOutbox(); saveCache(); flush();
}

/* ================================================================ branding */
function applyBrand(org) {
  const root = document.documentElement.style;
  const color = org && /^#[0-9a-f]{6}$/i.test(org.brand_color) ? org.brand_color : "#1d6b3f";
  root.setProperty("--brand", color); root.setProperty("--brand-ink", readableOn(color));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
  if (org) {
    document.title = org.name;
    document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", org.name.split(/\s+/).slice(0, 2).join(" "));
    makeAppIcon(org).then((u) => document.querySelector('link[rel="apple-touch-icon"]')?.setAttribute("href", u));
  }
}
const orgMark = (org, size = 30) => org && org.logo
  ? `<img src="${esc(org.logo)}" alt="" style="height:${size}px;max-width:${size * 3}px;object-fit:contain;border-radius:6px">`
  : `<span class="org-initials" style="width:${size}px;height:${size}px;font-size:${size * 0.4}px">${esc(initials(org ? org.name : PLATFORM))}</span>`;
const logoMark = (size = 44) => `<svg width="${size}" height="${size}" viewBox="0 0 44 44" aria-hidden="true"><rect width="44" height="44" rx="12" fill="var(--brand)"/><circle cx="22" cy="13.5" r="3" fill="var(--brand-ink)"/><path d="M18 20h5.5v12M18 32h10" fill="none" stroke="var(--brand-ink)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/* ================================================================ routing */
function routeFromHash() { return (location.hash || "#today").slice(1) || "today"; }
function go(r) { if (location.hash !== "#" + r) location.hash = r; else { S.route = r; onRoute(); render(); } }
function onRoute() {
  if (S.route.startsWith("settings/team") && S.org) loadTeam();
  if (S.route.startsWith("settings/reminders") && S.org) loadIntegrations();
  if (S.route.startsWith("admin") && S.me && S.me.isAdmin && (!S.admin || !S.route.startsWith("admin/org"))) loadAdmin();
  if (S.route === "settings/billing" && S.org) loadBilling();
  if ((S.route === "settings/quickbooks" || S.route === "settings") && S.org) loadQb();
  if (S.route.startsWith("campaigns") && S.org) { loadCampaigns(); if (!S.integ) loadIntegrations(); }
  const m = S.route.match(/^c\/(.+)$/);
  if (m && S.org && !DEMO) S.be.log(S.org.id, m[1]).then((l) => { S.logs[m[1]] = l; render(true); }).catch(() => {});
}
const tab = () => S.route.startsWith("c/") || S.route.startsWith("campaigns") ? "customers" : S.route === "leads" ? "insights" : S.route.split("/")[0];

/* ================================================================ render */
function render(keepSheet) {
  const root = $("#root");
  if (S.screen === "loading") root.innerHTML = `<div class="login"><div class="login-logo">${S.org ? orgMark(S.org, 48) : logoMark()}<div class="muted">Loading…</div></div></div>`;
  else if (S.screen === "auth") root.innerHTML = viewAuth();
  else if (S.screen === "noorg") root.innerHTML = viewNoOrg();
  else if (S.screen === "wizard") root.innerHTML = viewWizard();
  else if (S.screen === "terms") root.innerHTML = viewTerms();
  else if (S.screen === "disabled") root.innerHTML = viewDisabled();
  else root.innerHTML = viewShell();
  if (!keepSheet) renderSheet();
  if (S.tour) requestAnimationFrame(() => placeTour(true));
}
function renderTop() { const el = $("#statusPill"); if (el) el.outerHTML = statusPill(); }
function statusPill() {
  const pending = Object.keys(S.outbox).length;
  if (DEMO) return `<span id="statusPill" class="status-pill">Demo</span>`;
  if (S.offline) return `<span id="statusPill" class="status-pill">Offline${pending ? ` · ${pending} to sync` : ""}</span>`;
  if (pending) return `<span id="statusPill" class="status-pill quiet">Saving…</span>`;
  return `<span id="statusPill"></span>`;
}

function viewShell() {
  if (!S.org) return `<header class="topbar"><div class="topbar-in"><span class="org-btn">${logoMark(30)}<span class="org-name">${esc(PLATFORM)} admin</span></span><button class="btn sm quiet" data-act="signout">Sign out</button></div></header><main>${S.me && S.me.isAdmin ? viewAdmin() : ""}</main>`;
  const t = tab();
  const due = workItems().filter((i) => i.due <= today()).length;
  const tabs = [["today", "Today", "today"], ["customers", "Customers", "users"], ["calendar", "Calendar", "calendar"], ["insights", "Insights", "leads"], ["settings", "Settings", "settings"]];
  let body;
  if (!S.loaded) body = `<div class="empty">Loading customers…</div>`;
  else if (S.route.startsWith("c/")) body = byId(S.route.slice(2)) ? viewCustomer(byId(S.route.slice(2))) : `<div class="empty">That customer isn't here anymore. <a href="#customers">See all customers</a></div>`;
  else if (S.route === "customers") body = viewCustomers();
  else if (S.route === "leads" || S.route === "insights") body = viewInsights();
  else if (S.route === "calendar") body = viewCalendar();
  else if (S.route.startsWith("settings")) body = viewSettings();
  else if (S.route === "campaigns") body = viewCampaigns();
  else if (S.route === "campaigns/new") body = viewCampaignNew();
  else if (S.route.startsWith("campaigns/")) body = viewCampaign(S.route.slice(10));
  else if (S.route.startsWith("admin")) body = S.me && S.me.isAdmin ? viewAdmin() : `<div class="empty">Admins only.</div>`;
  else body = viewToday();
  const fab = !canEdit() ? "" : ["today", "customers"].includes(S.route) ? `<button class="fab" data-act="newcust">${icon("plus")} Customer</button>`
    : S.route === "calendar" && S.customers.length ? `<button class="fab" data-act="book" data-date="${S.calDay}">${icon("plus")} Book visit</button>` : "";
  return `<header class="topbar"><div class="topbar-in">
    <button class="org-btn" data-act="orgs" aria-label="Switch company">${orgMark(S.org)}<span class="org-name">${esc(S.org.name)}</span>${S.orgs.length > 1 || (S.me && S.me.isAdmin) ? icon("down", 18) : ""}</button>
    ${S.role === "viewer" && !(S.me && S.me.isAdmin) ? `<span class="status-pill quiet">View only</span>` : ""}${statusPill()}</div></header>
  <main>${billingBanner()}${body}</main>${fab}${S.tour ? viewTour() : ""}
  <nav class="tabbar" aria-label="Sections"><div class="tabbar-in">${tabs.map(([k, l, ic]) => `<a href="#${k}" ${t === k ? 'aria-current="page"' : ""}>${icon(ic, 24)}<span>${l}</span>${k === "today" && due ? `<span class="dot num">${due}</span>` : ""}</a>`).join("")}</div></nav>`;
}

/* ---------------------------------------------------------------- auth screens */
function viewAuth() {
  const m = S.authMode;
  const title = { signin: "Sign in", signup: "Create your account", forgot: "Reset your password", newpass: "Choose a new password", check: "Check your email" }[m];
  let body = "";
  if (m === "check") body = `<p class="muted">${esc(S.authMsg)}</p><button class="btn block" data-act="auth-mode" data-mode="signin">Back to sign in</button>`;
  else body = `<form class="stack" data-form="auth">
    ${m === "signup" ? `<label class="field"><span>Your name</span><input type="text" name="name" id="a-name" autocomplete="name" required></label>` : ""}
    ${m !== "newpass" ? `<label class="field"><span>Email</span><input type="email" name="email" id="a-email" autocomplete="email" required></label>` : ""}
    ${m === "signup" && CFG.termsVersion ? `<label class="check consent" style="order:9"><input type="checkbox" name="agree" id="a-agree" required><span class="small">I agree to the <a href="/legal/terms.html" target="_blank" rel="noopener">Terms of Service</a> and <a href="/legal/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</span></label>` : ""}
    ${m !== "forgot" ? `<label class="field"><span>${m === "newpass" ? "New password" : "Password"}</span><input type="password" name="password" id="a-pass" autocomplete="${m === "signin" ? "current-password" : "new-password"}" minlength="${m === "signin" ? 1 : 8}" required></label>` : ""}
    <div class="err" id="authErr">${esc(S.authMsg)}</div>
    <button class="btn primary block" type="submit">${{ signin: "Sign in", signup: "Create account", forgot: "Email me a reset link", newpass: "Save password" }[m]}</button></form>
    <div class="auth-links">${m === "signin" ? `<button class="btn quiet" data-act="auth-mode" data-mode="forgot">Forgot password?</button><button class="btn quiet" data-act="auth-mode" data-mode="signup">Create an account</button>`
      : m !== "newpass" ? `<button class="btn quiet" data-act="auth-mode" data-mode="signin">I already have an account</button>` : ""}</div>`;
  const invite = LS.get("inf_invite") ? `<div class="notice small">${icon("team", 20)}<div class="body">You've been invited to join a company. Sign in or create an account with any email to accept.</div></div>` : "";
  return `<div class="login"><div class="card"><div class="login-logo">${logoMark()}<div class="small muted">${esc(PLATFORM)}</div><h1>${title}</h1></div>${invite}${body}</div></div>`;
}

function viewNoOrg() {
  return `<div class="login"><div class="card"><div class="login-logo">${logoMark()}<h1>Welcome${S.me && S.me.name ? ", " + esc(firstName(S.me.name)) : ""}</h1><p class="muted">Your account is ready, but it isn't linked to a company yet.</p></div>
  ${CFG.allowSelfSignup ? `<form class="stack" data-form="neworg"><label class="field"><span>Start a company</span><input type="text" id="no-name" name="name" required placeholder="Company name"></label><button class="btn primary block" type="submit">Create company</button></form>` : ""}
  <div class="notice small"><div class="body">Ask your company's admin to add <strong>${esc(S.me ? S.me.email : "your email")}</strong>. Once they do, tap below.</div></div>
  <div class="auth-links"><button class="btn quiet" data-act="recheck">I've been added, check again</button><button class="btn quiet" data-act="signout">Sign out</button></div></div></div>`;
}

/* ---------------------------------------------------------------- company setup wizard */
function startWizard() {
  const o = S.org, s = { ...DEFAULT_SETTINGS, ...(o.settings || {}) };
  if (!s.ownerName && S.me && S.me.name) s.ownerName = firstName(S.me.name);
  S.wizard = { step: 0, d: { name: o.name, brand_color: o.brand_color || "#1d6b3f", logo: o.logo || null, phone: o.phone || "", email: o.email || (S.me ? S.me.email : ""), website: o.website || "", review_link: o.review_link || "", settings: s } };
  S.screen = "wizard"; render();
}
function wizardPreview(d) {
  const ink = readableOn(d.brand_color);
  return `<div class="preview" aria-hidden="true"><div class="preview-bar" style="background:${esc(d.brand_color)};color:${ink}">
    ${d.logo ? `<img src="${esc(d.logo)}" alt="" style="height:26px;max-width:90px;object-fit:contain;background:#fff;border-radius:6px;padding:2px">` : `<span class="org-initials" style="width:26px;height:26px;font-size:11px;background:${ink};color:${esc(d.brand_color)}">${esc(initials(d.name))}</span>`}
    <strong>${esc(d.name || "Your company")}</strong></div>
    <div class="preview-body"><div class="preview-line"></div><div class="preview-line short"></div><span class="preview-btn" style="background:${esc(d.brand_color)};color:${ink}">Book tune-up</span></div></div>`;
}
function viewWizard() {
  const w = S.wizard, d = w.d, s = d.settings;
  const steps = ["Your brand", "Contact details", "Reminders"];
  let body = "";
  if (w.step === 0) body = `
    <label class="field"><span>Company name</span><input type="text" id="w-name" data-w="name" value="${esc(d.name)}" required></label>
    <div class="field"><span>Logo</span><div class="logo-pick">${d.logo ? `<img src="${esc(d.logo)}" alt="Your logo">` : `<div class="logo-empty">${icon("building", 26)}</div>`}
      <div class="row-btns"><label class="btn sm" for="w-logo">${d.logo ? "Change" : "Upload logo"}</label><input type="file" id="w-logo" accept="image/*" class="hidden">${d.logo ? `<button class="btn sm quiet" data-act="w-nologo">Remove</button>` : ""}</div></div></div>
    <div class="field"><span>Brand colour</span><div class="swatches">${BRAND_SWATCHES.map((c) => `<button class="swatch" data-act="w-color" data-c="${c}" style="background:${c}" aria-label="Colour ${c}" aria-pressed="${d.brand_color.toLowerCase() === c}"></button>`).join("")}
      <label class="swatch custom" aria-label="Pick any colour"><input type="color" id="w-color" value="${esc(d.brand_color)}"></label></div></div>
    ${wizardPreview(d)}`;
  else if (w.step === 1) body = `
    <p class="muted">These go on every reminder your customers get.</p>
    <label class="field"><span>Your first name (signs messages)</span><input type="text" data-ws="ownerName" id="w-owner" value="${esc(s.ownerName)}" placeholder="e.g. Jayden"></label>
    <label class="field"><span>Business phone</span><input type="tel" data-w="phone" id="w-phone" value="${esc(d.phone)}"></label>
    <label class="field"><span>Email (customer replies go here)</span><input type="email" data-w="email" id="w-email" value="${esc(d.email)}"></label>
    <label class="field"><span>Website</span><input type="text" data-w="website" id="w-web" value="${esc(d.website)}" placeholder="yourcompany.com"></label>
    <label class="field"><span>Google review link <span class="muted">(optional)</span></span><input type="text" data-w="review_link" id="w-rev" value="${esc(d.review_link)}" placeholder="https://g.page/r/…"></label>`;
  else body = `
    <p class="muted">You can change any of this later in Settings.</p>
    <div class="card"><h3>Your maintenance plan</h3><div class="small muted">You can add more plans later in Settings → Maintenance plans.</div><div class="grid2">
      <label class="field"><span>Plan name</span><input type="text" data-ws="planName" id="w-pn" value="${esc(s.planName)}"></label>
      <label class="field"><span>Price per year</span><input type="number" min="0" data-ws="planPrice" id="w-pp" value="${esc(s.planPrice)}"></label>
      <label class="field"><span>Tune-up every</span><select data-ws="planInterval" id="w-pi">${[3, 4, 6, 12].map((n) => `<option value="${n}" ${Number(s.planInterval) === n ? "selected" : ""}>${n} months</option>`).join("")}</select></label></div></div>
    <div class="card"><h3>Send automatically</h3><div class="small muted">Only to customers who've said yes to reminders.</div>
      ${autoKindChecks(s, "w")}</div>`;
  return `<div class="wizard"><div class="wizard-in">
    <div class="steps">${steps.map((t, i) => `<span class="${i === w.step ? "on" : i < w.step ? "done" : ""}">${i + 1}. ${t}</span>`).join("")}</div>
    <h1>${["Make it yours", "How customers reach you", "Reminders"][w.step]}</h1>
    <div class="stack">${body}</div>
    <div class="wizard-actions">${w.step ? `<button class="btn" data-act="w-back">Back</button>` : `<span></span>`}<button class="btn primary" data-act="w-next">${w.step === 2 ? "Finish setup" : "Continue"}</button></div>
  </div></div>`;
}
function autoKindChecks(s, prefix) {
  const k = s.autoKinds || [];
  return [["maint", "Tune-up reminders", `${s.remindDaysBefore || 14} days before each tune-up is due`], ["review", "Review requests", "2 days after a job"], ["checkin", "Check-ins", "A week after a repair or install"]]
    .map(([v, t, d]) => `<label class="check"><input type="checkbox" data-kind="${v}" id="${prefix}-k-${v}" ${k.includes(v) ? "checked" : ""}><span><span class="t">${t}</span><br><span class="d">${d}</span></span></label>`).join("");
}

/* ---------------------------------------------------------------- work queue */
function workItems() {
  const t = today(), items = [];
  for (const c of S.customers) {
    for (const f of openFollowups(c)) items.push({ kind: "fu", c, f, due: f.due });
    const m = maintDue(c);
    if (m && !(c.maintSnooze && c.maintSnooze > t) && !bookedTuneUp(c, t)) items.push({ kind: "maint", c, due: m.date, src: m.src });
  }
  return items.sort((a, b) => (a.due < b.due ? -1 : 1));
}
function visitRow(x) {
  const c = x.c;
  return `<div class="item" data-act="open" data-id="${c.id}"><span class="time-tag">${x.time ? esc(fmtTime(x.time)) : "Any time"}</span>
    <div class="body"><div class="title">${esc(c.name)}</div><div class="sub">${esc(VISIT_LABEL[x.a.type] || "Visit")}${x.a.note ? " · " + esc(x.a.note) : c.address ? " · " + esc(c.address) : ""}</div></div>
    <div class="end">${c.address ? `<a class="icon-btn" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(c.address)}" target="_blank" rel="noopener" aria-label="Directions">${icon("map", 20)}</a>` : ""}${canEdit() ? `<button class="icon-btn solid" data-act="apptdone" data-id="${c.id}" data-appt="${x.a.id}" aria-label="Done: log the job">${icon("check", 20)}</button>` : ""}</div></div>`;
}
function dueChip(s) { const w = when(s); return `<span class="chip ${w.tone}">${esc(w.text)}</span>`; }
function itemRow(i) {
  const c = i.c, ex = c.example ? `<span class="chip example">Example</span>` : "";
  if (i.kind === "fu") {
    const label = i.f.note || FU_KIND[i.f.kind] || "Follow up";
    const tpl = ["review", "checkin", "quote", "maint"].includes(i.f.kind) ? i.f.kind : "custom";
    return `<div class="item" data-act="open" data-id="${c.id}"><span class="marker ${diff(today(), i.due) < 0 ? "bad" : "warn"}"></span>
      <div class="body"><div class="title">${esc(c.name)} ${ex}</div><div class="sub">${dueChip(i.due)} ${esc(label)}</div></div>
      <div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="${tpl}" aria-label="Message ${esc(c.name)}">${icon("message", 20)}</button>${canEdit() ? `<button class="icon-btn solid" data-act="fudone" data-id="${c.id}" data-fu="${i.f.id}" aria-label="Mark done">${icon("check", 20)}</button>` : ""}</div></div>`;
  }
  return `<div class="item" data-act="open" data-id="${c.id}"><span class="marker ${season()}"></span>
    <div class="body"><div class="title">${esc(c.name)} ${ex}</div><div class="sub">${dueChip(i.due)} ${i.src === "plan" ? esc(planName(c, S.org)) + " tune-up" : "Yearly tune-up"}</div></div>
    <div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="maint" aria-label="Message ${esc(c.name)}">${icon("message", 20)}</button>${canEdit() ? `<button class="icon-btn solid" data-act="visit" data-id="${c.id}" data-type="Maintenance" aria-label="Log tune-up">${icon("wrench", 20)}</button>` : ""}</div></div>`;
}

/* ---------------------------------------------------------------- Today */
function viewToday() {
  const t = today(), items = workItems();
  const now = items.filter((i) => (i.kind === "fu" ? i.due <= t : diff(t, i.due) <= 14));
  const soon = items.filter((i) => !now.includes(i) && diff(t, i.due) <= 30);
  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const name = S.me && S.me.name ? ", " + esc(firstName(S.me.name)) : "";
  let h = `<div class="page-h"><h1>${hello}${name}</h1><div class="muted">${esc(fmtLong(t))} · ${now.length ? `${now.length} thing${now.length > 1 ? "s" : ""} need${now.length > 1 ? "" : "s"} you` : "You're all caught up"}</div></div>`;
  h += gettingStarted();
  h += pushPrompt();
  const booked = calendarItems(S.customers, t, t).filter((x) => x.kind === "visit");
  if (booked.length) h += `<section class="section"><div class="section-h"><h2>Booked today</h2><a class="btn sm quiet" href="#calendar">Calendar</a></div><div class="list">${booked.map(visitRow).join("")}</div></section>`;
  if (!S.customers.length) h += `<div class="card welcome"><h2>Add your first customer</h2><p class="muted">Customers, their equipment and service history all live here. Reminders and follow-ups build themselves as you log jobs.</p>${canEdit() ? `<div class="row-btns"><button class="btn primary" data-act="newcust">${icon("plus", 18)} Add customer</button>${canAdmin() ? `<a class="btn" href="#settings/import" data-act="imp-start" data-v="customers">Import from QuickBooks</a>` : ""}</div>` : ""}</div>`;
  else h += `<section class="section" data-tour="needs"><div class="section-h"><h2>Needs you</h2></div><div class="list">${now.length ? now.map(itemRow).join("") : `<div class="empty">${icon("check", 28)}<br>Nothing due. Nice work.</div>`}</div></section>`;
  h += seasonCard();
  if (soon.length) h += `<section class="section"><div class="section-h"><h2>Coming up</h2><span class="muted small">Next 30 days</span></div><div class="list">${soon.map(itemRow).join("")}</div></section>`;
  return h;
}
function pushPrompt() {
  if (DEMO || S.pushOn || LS.get("inf_push_dismiss_" + (S.org && S.org.id))) return "";
  if (isPhone() && !isStandalone()) return `<div class="notice">${icon("download", 22)}<div class="body"><strong>Install the app on this phone</strong><div class="small">It opens from your home screen, works with no signal${isIOS() ? ", and it's needed for morning reminders on iPhone" : " and sends you a morning summary"}.</div><button class="btn sm primary" data-act="${installEvt ? "install-now" : "install"}">${installEvt ? "Install" : "Show me how"}</button></div><button class="icon-btn plain" data-act="push-dismiss" aria-label="Dismiss">${icon("x", 18)}</button></div>`;
  if (!("PushManager" in window)) return "";
  return `<div class="notice">${icon("bell", 22)}<div class="body"><strong>Get a heads-up every morning</strong><div class="small">A quick summary of follow-ups and tune-ups, right on your phone.</div><button class="btn sm primary" data-act="push-on" style="margin-top:8px">Turn on notifications</button></div><button class="icon-btn plain" data-act="push-dismiss" aria-label="Dismiss">${icon("x", 18)}</button></div>`;
}
function seasonTargets() {
  const types = season() === "heat" ? HEAT : COOL, t = today();
  return S.customers.filter((c) => (c.equipment || []).some((e) => types.includes(e.type))).filter((c) => { const lm = lastVisit(c, "Maintenance"); return !lm || diff(lm.date, t) > 270; });
}
function seasonCard() {
  const list = seasonTargets(); if (!list.length) return "";
  const heat = season() === "heat";
  return `<section class="section"><div class="section-h"><h2>${heat ? "Heating" : "Cooling"} season</h2><span class="muted small">${list.length} haven't had a tune-up in 9+ months</span></div>
  <div class="list">${list.slice(0, 4).map((c) => { const lm = lastVisit(c, "Maintenance"); return `<div class="item" data-act="open" data-id="${c.id}"><span class="season-ic ${heat ? "heat" : "cool"}">${icon(heat ? "flame" : "snow", 18)}</span><div class="body"><div class="title">${esc(c.name)}</div><div class="sub">${lm ? "Last tune-up " + esc(fmt(lm.date)) : "No tune-up on record"}</div></div><div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="${c.plan && c.plan.active ? "maint" : "winback"}" aria-label="Message">${icon("message", 20)}</button></div></div>`; }).join("")}
  ${list.length > 4 ? `<button class="item more" data-act="season-all">See all ${list.length}</button>` : ""}</div></section>`;
}

/* ---------------------------------------------------------------- Customers */
function viewCustomers() {
  const q = S.q.trim().toLowerCase();
  const F = { all: () => true, plan: (c) => c.plan && c.plan.active, auto: (c) => c.autoNotify && c.autoNotify.on, open: (c) => openFollowups(c).length > 0 };
  let list = S.customers.filter(F[S.filter] || F.all);
  if (q) list = list.filter((c) => [c.name, c.phone, c.email, c.address, c.notes, ...(c.equipment || []).map((e) => `${e.brand} ${e.model} ${e.serial}`)].join(" ").toLowerCase().includes(q));
  list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const fl = [["all", "All"], ["plan", plans().length === 1 ? plans()[0].name : "On a plan"], ["auto", "Auto reminders"], ["open", "Has to-dos"]];
  return `<div class="page-h page-h-row"><div><h1>Customers</h1><div class="muted">${S.customers.length} total</div></div>${canAdmin() ? `<a class="btn sm" href="#campaigns">${icon("mail", 16)} Email customers</a>` : ""}</div>
  <div class="search">${icon("search", 20)}<input type="search" id="search" placeholder="Name, phone, address or serial" value="${esc(S.q)}" aria-label="Search customers"></div>
  <div class="chips">${fl.map(([k, l]) => `<button data-act="filter" data-f="${k}" aria-pressed="${S.filter === k}">${esc(l)}</button>`).join("")}</div>
  <div class="list">${list.map((c) => { const md = maintDue(c), n = openFollowups(c).length;
    return `<div class="item" data-act="open" data-id="${c.id}"><span class="avatar">${esc(initials(c.name))}</span><div class="body"><div class="title">${esc(c.name)} ${c.example ? '<span class="chip example">Example</span>' : ""}</div><div class="sub">${esc([c.address, c.phone].filter(Boolean).join(" · ") || "No contact details")}</div></div>
    <div class="end">${n ? `<span class="chip warn">${n} to-do</span>` : md && diff(today(), md.date) <= 30 ? dueChip(md.date) : ""}${icon("chevron", 18)}</div></div>`; }).join("") || `<div class="empty">${S.customers.length ? "No customers match." : `No customers yet.${canAdmin() ? ` <a href="#settings/import" data-act="imp-start" data-v="customers">Import them from QuickBooks or a spreadsheet</a>.` : ""}`}</div>`}</div>`;
}

function viewCustomer(c) {
  const md = maintDue(c), t = today(), s = settings(), ra = Number(s.replaceAge) || 15;
  const visits = visitsSorted(c), spent = visits.reduce((a, v) => a + (Number(v.amount) || 0), 0);
  const an = c.autoNotify || {};
  const contact = [
    c.phone ? `<a href="${telHref(c.phone)}">${icon("phone")}Call</a>` : `<span>${icon("phone")}Call</span>`,
    c.phone ? `<a href="#" data-act="msg" data-id="${c.id}" data-tpl="custom">${icon("message")}Text</a>` : `<span>${icon("message")}Text</span>`,
    c.email ? `<a href="#" data-act="msg" data-id="${c.id}" data-tpl="custom" data-ch="email">${icon("mail")}Email</a>` : `<span>${icon("mail")}Email</span>`,
    c.address ? `<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(c.address)}" target="_blank" rel="noopener">${icon("map")}Directions</a>` : `<span>${icon("map")}Directions</span>`,
  ].join("");
  const fus = (c.followups || []).filter((f) => !f.done).sort((a, b) => (a.due < b.due ? -1 : 1));
  const doneFus = (c.followups || []).filter((f) => f.done).slice(-3).reverse();
  const eq = (c.equipment || []).map((e) => {
    const a = equipAge(e), pct = a === null ? 0 : Math.min(100, (a / ra) * 100), tone = a === null ? "" : a >= ra ? "bad" : a >= ra - 3 ? "warn" : "ok";
    const warr = validDate(e.warrantyEnd) ? (e.warrantyEnd < t ? `Warranty ended ${fmt(e.warrantyEnd)}` : `Warranty to ${fmt(e.warrantyEnd)}`) : "";
    return `<div class="eq" data-act="editeq" data-id="${c.id}" data-eq="${e.id}"><div class="eq-h"><strong>${esc(e.type)}</strong><span class="row-btns">${a !== null ? `<span class="chip ${tone}">${a} yrs old</span>` : ""}${e.refrigerant === "R-22" ? '<span class="chip bad">R-22</span>' : ""}</span></div>
      ${a !== null ? `<div class="age"><i class="${tone}" style="width:${pct}%"></i></div>` : ""}
      <div class="small muted">${esc([e.brand, e.model, e.filterSize ? "Filter " + e.filterSize : "", warr].filter(Boolean).join(" · "))}</div>
      ${e.notes ? `<div class="note-text">${esc(e.notes)}</div>` : ""}
      ${a !== null && a >= ra - 3 ? `<button class="btn sm" data-act="msg" data-id="${c.id}" data-tpl="replace" data-eq="${e.id}">Offer a replacement quote</button>` : ""}</div>`;
  }).join("");
  const log = (S.logs[c.id] || []).filter((l) => l.status === "sent").slice(0, 3);
  return `<button class="back" data-act="back">${icon("back", 20)}Customers</button>
  ${c.qbDeleted ? `<div class="banner warn">${icon("swap", 20)}<div class="body"><strong>Deleted in QuickBooks</strong><div class="small">This customer was deleted or made inactive in QuickBooks on ${esc(fmt(c.qbDeleted))}.</div></div>${canAdmin() ? `<a class="btn sm" href="#settings/quickbooks">Review</a>` : ""}</div>` : ""}
  <section class="hero"><div class="hero-top"><span class="avatar lg">${esc(initials(c.name))}</span><div class="body"><h1>${esc(c.name)}</h1>
    <div class="muted small">${esc([c.address, c.source ? "via " + c.source : ""].filter(Boolean).join(" · "))}</div>
    <div class="row-btns" style="margin-top:6px">${c.plan && c.plan.active ? `<span class="chip acc">${esc(planName(c, S.org))}</span>` : ""}${an.on ? `<span class="chip ok">Auto reminders on</span>` : ""}${c.emailOptOut ? `<span class="chip bad">Unsubscribed ${esc(fmt(c.emailOptOut))}</span>` : ""}${c.example ? '<span class="chip example">Example</span>' : ""}</div></div>
    ${canEdit() ? `<button class="icon-btn" data-act="editcust" data-id="${c.id}" aria-label="Edit customer">${icon("edit", 20)}</button>` : ""}</div>
    <div class="contact">${contact}</div></section>

  <section class="card next-card"><div class="next-row"><div><div class="small muted">Next tune-up</div>
    ${canEdit() ? `<button class="date-btn" data-act="editdue" data-id="${c.id}" aria-label="Change next tune-up date"><span class="big-date">${md ? esc(fmt(md.date)) : "Set a date"}</span>${icon("edit", 16)}</button>` : `<div class="big-date">${md ? esc(fmt(md.date)) : "Not scheduled"}</div>`}
    ${bookedTuneUp(c, t) ? `<span class="chip ok">Booked ${esc(fmt(bookedTuneUp(c, t).date))}</span>` : md && diff(t, md.date) <= 6 ? dueChip(md.date) : ""}</div>
    ${canEdit() ? `<div class="row-btns"><button class="btn" data-act="book" data-id="${c.id}">${icon("calendar", 18)} Book</button><button class="btn primary" data-act="visit" data-id="${c.id}" data-type="Maintenance">${icon("wrench", 18)} Log tune-up</button></div>` : ""}</div>
    <div class="divider"></div>
    ${c.plan && c.plan.active ? `<div class="setting"><div class="body"><strong>${esc(planName(c, S.org))}</strong><div class="small muted">${money(c.plan.price, s.currency)}/yr · tune-up every ${esc(c.plan.interval)} months · since ${esc(fmt(c.plan.startDate))}</div></div>${canEdit() ? `<button class="btn sm" data-act="changeplan" data-id="${c.id}">Change</button>` : ""}</div>`
      : plans().length ? `<div class="setting"><div class="body"><strong>Not on a maintenance plan</strong><div class="small muted">${plans().length === 1 ? `${esc(plans()[0].name)}: ${money(plans()[0].price, s.currency)}/yr for tune-ups every ${esc(plans()[0].interval)} months` : `${plans().length} plans available`}</div></div>${canEdit() ? `<button class="btn sm" data-act="joinplan" data-id="${c.id}">Sign up</button>` : ""}</div>`
      : `<div class="small muted">No maintenance plans yet.${canAdmin() ? ` <a href="#settings/plans">Add one</a>` : ""}</div>`}</section>

  <section class="card"><div class="setting"><div class="body"><strong>Automatic reminders</strong><div class="small muted">${an.on ? `By ${[an.email ? "email" : "", an.sms ? "text" : ""].filter(Boolean).join(" and ") || "…"} · agreed ${esc(fmt(an.consentDate))}` : an.optedOutAt ? `They opted out on ${esc(fmt(an.optedOutAt))}` : "Tune-up reminders, review requests and check-ins, sent for you"}</div></div>
    <label class="switch"><input type="checkbox" data-act="auto-toggle" data-id="${c.id}" ${an.on ? "checked" : ""} ${canEdit() ? "" : "disabled"} aria-label="Automatic reminders"><i></i></label></div>
    ${log.length ? `<div class="small muted">${log.map((l) => `Sent ${esc(l.detail || l.kind)} by ${esc(l.channel)} · ${esc(fmt(l.created_at.slice(0, 10)))}`).join("<br>")}</div>` : ""}</section>

  ${upcomingVisits(c, t).length ? `<section class="section"><div class="section-h"><h2>Booked</h2></div><div class="list">${upcomingVisits(c, t).map((a) => `<div class="item" data-act="editappt" data-id="${c.id}" data-appt="${a.id}"><span class="time-tag">${esc(when(a.date).text === fmt(a.date) ? fmt(a.date) : when(a.date).text)}<br><span class="small">${a.time ? esc(fmtTime(a.time)) : ""}</span></span><div class="body"><div class="title">${esc(VISIT_LABEL[a.type] || "Visit")}</div><div class="sub">${esc(a.note || (fmtLong(a.date)))}</div></div><div class="end">${canEdit() ? `<button class="icon-btn solid" data-act="apptdone" data-id="${c.id}" data-appt="${a.id}" aria-label="Done: log the job">${icon("check", 20)}</button>` : ""}</div></div>`).join("")}</div></section>` : ""}

  <section class="section" data-tour="todo"><div class="section-h"><h2>To-do</h2>${canEdit() ? `<button class="btn sm quiet" data-act="addfu" data-id="${c.id}">${icon("plus", 16)} Add</button>` : ""}</div>
  <div class="list">${fus.map((f) => `<div class="item"><span class="marker ${f.due < t ? "bad" : f.due === t ? "warn" : ""}"></span><div class="body"><div class="title">${esc(f.note || FU_KIND[f.kind])}</div></div><div class="end">${dueChip(f.due)}${canEdit() ? `<button class="icon-btn solid" data-act="fudone" data-id="${c.id}" data-fu="${f.id}" aria-label="Mark done">${icon("check", 20)}</button>` : ""}</div></div>`).join("")
    || `<div class="empty small">Nothing to do for ${esc(firstName(c.name))}.</div>`}
    ${doneFus.map((f) => `<div class="item done"><span class="marker ok"></span><div class="body"><div class="title">${esc(f.note || FU_KIND[f.kind])}</div><div class="sub">${f.autoSent ? "Sent automatically" : "Done"} ${esc(fmt(f.doneAt))}</div></div></div>`).join("")}</div></section>

  <section class="section" data-tour="equipment"><div class="section-h"><h2>Equipment</h2>${canEdit() ? `<button class="btn sm quiet" data-act="addeq" data-id="${c.id}">${icon("plus", 16)} Add</button>` : ""}</div>
  ${eq ? `<div class="stack">${eq}</div>` : `<div class="list"><div class="empty small">Add their furnace, AC and so on to track age, warranty and filter size.</div></div>`}</section>

  <section class="section"><div class="section-h"><h2>Service history</h2>${canEdit() ? `<button class="btn sm quiet" data-act="visit" data-id="${c.id}">${icon("plus", 16)} Log a job</button>` : ""}</div>
  <div class="list">${visits.map((v) => `<div class="item" data-act="editvisit" data-id="${c.id}" data-v="${v.id}"><span class="marker ${v.type === "Maintenance" ? "ok" : v.type === "Repair" ? "warn" : ""}"></span><div class="body"><div class="title">${esc(VISIT_LABEL[v.type] || v.type)} <span class="muted small">${esc(fmt(v.date))}</span></div>${v.summary ? `<div class="sub wrap">${esc(v.summary)}</div>` : ""}${v.notes ? `<div class="note-text">${esc(v.notes)}</div>` : ""}</div><div class="end num small">${v.amount ? money(v.amount, s.currency) : ""}</div></div>`).join("")
    || `<div class="empty small">No jobs logged yet.</div>`}</div>
  ${visits.length ? `<div class="small muted center">${visits.length} job${visits.length > 1 ? "s" : ""} · ${money(spent, s.currency)} total</div>` : ""}</section>

  ${c.notes || c.access ? `<section class="card"><dl class="kv">${c.access ? `<dt>Access</dt><dd>${esc(c.access)}</dd>` : ""}${c.notes ? `<dt>Notes</dt><dd class="wrap">${esc(c.notes)}</dd>` : ""}</dl></section>` : ""}`;
}

/* ---------------------------------------------------------------- Calendar */
const CAL_KIND = { visit: "Booked visit", tuneup: "Tune-up due", followup: "Follow-up", warranty: "Warranty ends" };
function calRow(x) {
  const c = x.c;
  return `<div class="item" data-act="open" data-id="${c.id}"><span class="kind-dot ${x.kind}"></span>
    <div class="body"><div class="title">${x.kind === "visit" && x.time ? `<span class="muted num">${esc(fmtTime(x.time))}</span> ` : ""}${esc(x.title)}</div><div class="sub">${esc(CAL_KIND[x.kind])}${x.sub ? " · " + esc(x.sub) : ""}</div></div>
    ${x.kind === "visit" && canEdit() ? `<button class="icon-btn" data-act="editappt" data-id="${c.id}" data-appt="${x.a.id}" aria-label="Change visit">${icon("edit", 18)}</button>` : icon("chevron", 18)}</div>`;
}
function viewCalendar() {
  const [y, mo] = S.calMonth.split("-").map(Number);
  const first = new Date(y, mo - 1, 1), daysIn = new Date(y, mo, 0).getDate();
  const startPad = (first.getDay() + 6) % 7; // weeks start Monday
  const gridFrom = addDays(`${S.calMonth}-01`, -startPad), cells = Math.ceil((startPad + daysIn) / 7) * 7, gridTo = addDays(gridFrom, cells - 1);
  const F = S.calFilter;
  const all = calendarItems(S.customers, S.calView === "list" ? today() : gridFrom, S.calView === "list" ? addDays(today(), 60) : gridTo).filter((x) => F === "all" || x.kind === F);
  const byDay = {}; for (const x of all) (byDay[x.date] = byDay[x.date] || []).push(x);
  const t = today();
  const filters = `<div class="chips">${[["all", "Everything"], ["visit", "Booked"], ["tuneup", "Tune-ups due"], ["followup", "Follow-ups"], ["warranty", "Warranties"]].map(([k, l]) => `<button data-act="cal-filter" data-f="${k}" aria-pressed="${F === k}">${k !== "all" ? `<span class="kind-dot ${k}"></span>` : ""}${l}</button>`).join("")}</div>`;
  const head = `<div class="page-h cal-head"><div><h1>Calendar</h1><div class="muted">${S.customers.length ? "Tap a day to see what's on" : "Dates appear here as you add customers"}</div></div>
    <button class="btn sm" data-act="cal-sync">${icon("calendar", 16)} Sync to phone</button></div>
    <div class="segmented"><a href="#" data-act="cal-view" data-v="month" aria-current="${S.calView === "month"}">Month</a><a href="#" data-act="cal-view" data-v="list" aria-current="${S.calView === "list"}">Next 60 days</a></div>${filters}`;
  if (S.calView === "list") {
    const days = Object.keys(byDay).sort();
    return head + (days.length ? days.map((d) => `<section class="section"><div class="section-h"><h2>${esc(d === t ? "Today" : d === addDays(t, 1) ? "Tomorrow" : fmtLong(d))}</h2></div><div class="list">${byDay[d].map(calRow).join("")}</div></section>`).join("")
      : `<div class="list"><div class="empty">Nothing in the next 60 days.</div></div>`);
  }
  const monthName = first.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  let grid = "";
  for (let i = 0; i < cells; i++) {
    const d = addDays(gridFrom, i), list = byDay[d] || [], inMonth = d.slice(0, 7) === S.calMonth;
    const kinds = [...new Set(list.map((x) => x.kind))];
    grid += `<button class="cal-cell ${inMonth ? "" : "out"} ${d === t ? "today" : ""} ${d === S.calDay ? "sel" : ""}" data-act="cal-day" data-date="${d}" aria-label="${esc(fmtLong(d))}${list.length ? `, ${list.length} item${list.length > 1 ? "s" : ""}` : ""}">
      <span class="n">${Number(d.slice(8))}</span>${list.length ? `<span class="dots">${kinds.slice(0, 4).map((k) => `<i class="kind-dot ${k}"></i>`).join("")}</span>${list.length > 1 ? `<span class="cnt">${list.length}</span>` : ""}` : ""}</button>`;
  }
  const dayList = byDay[S.calDay] || [];
  return head + `<div class="card cal-card"><div class="cal-nav"><button class="icon-btn plain" data-act="cal-prev" aria-label="Previous month">${icon("back", 20)}</button><strong>${esc(monthName)}</strong><button class="icon-btn plain" data-act="cal-next" aria-label="Next month">${icon("chevron", 20)}</button></div>
    <div class="cal-grid">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((w) => `<span class="wd">${w}</span>`).join("")}${grid}</div>
    ${S.calMonth !== t.slice(0, 7) || S.calDay !== t ? `<button class="btn sm quiet" data-act="cal-today">Back to today</button>` : ""}</div>
  <section class="section" id="cal-agenda"><div class="section-h"><h2>${esc(S.calDay === t ? "Today" : fmtLong(S.calDay))}</h2>${canEdit() && S.customers.length ? `<button class="btn sm quiet" data-act="book" data-date="${S.calDay}">${icon("plus", 16)} Book</button>` : ""}</div>
  <div class="list">${dayList.length ? dayList.map(calRow).join("") : `<div class="empty small">Nothing on this day.</div>`}</div></section>`;
}

/* ---------------------------------------------------------------- Leads */
function leads() {
  const t = today(), s = settings(), ra = Number(s.replaceAge) || 15, out = { replace: [], soon: [], warranty: [], plan: [], winback: [] };
  for (const c of S.customers) {
    for (const e of c.equipment || []) {
      const a = equipAge(e);
      if ((a !== null && a >= ra) || e.refrigerant === "R-22") out.replace.push({ c, e, a });
      else if (a !== null && a >= ra - 3) out.soon.push({ c, e, a });
      if (validDate(e.warrantyEnd)) { const n = diff(t, e.warrantyEnd); if (n >= 0 && n <= 120) out.warranty.push({ c, e, n }); }
    }
    const lv = lastVisit(c);
    if (!(c.plan && c.plan.active) && lv && diff(lv.date, t) <= 540) out.plan.push({ c, repairs: (c.visits || []).filter((v) => v.type === "Repair" && diff(v.date, t) <= 730).length });
    if (lv && diff(lv.date, t) > 540) out.winback.push({ c, lv });
  }
  out.replace.sort((a, b) => (b.a || 0) - (a.a || 0)); out.plan.sort((a, b) => b.repairs - a.repairs);
  return out;
}
function leadSection(title, hint, arr, row) {
  if (!arr.length) return "";
  return `<section class="section"><div class="section-h"><h2>${title}</h2><span class="muted small">${arr.length}</span></div><div class="small muted pad">${hint}</div><div class="list">${arr.map(row).join("")}</div></section>`;
}
function viewLeads(embedded) {
  const L = leads(), s = settings(), cur = s.currency;
  const t = today(), yr = addDays(t, -365);
  const jobs = S.customers.flatMap((c) => (c.visits || []).filter((v) => v.date >= yr && v.date <= t));
  const billed = jobs.reduce((a, v) => a + (Number(v.amount) || 0), 0);
  const members = S.customers.filter((c) => c.plan && c.plan.active);
  const recurring = members.reduce((a, c) => a + (Number(c.plan.price) || 0), 0);
  const nm = (c) => `${esc(c.name)} ${c.example ? '<span class="chip example">Example</span>' : ""}`;
  const filters = filterList();
  const bySrc = {}; for (const c of S.customers) { const k = c.source || "Unknown"; bySrc[k] = (bySrc[k] || 0) + (c.visits || []).reduce((a, v) => a + (Number(v.amount) || 0), 0); }
  const srcArr = Object.entries(bySrc).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]); const maxS = Math.max(1, ...srcArr.map((x) => x[1]));
  const anyLeads = L.replace.length + L.soon.length + L.warranty.length + L.plan.length + L.winback.length;
  return `${embedded ? "" : `<div class="page-h"><h1>Leads</h1><div class="muted">Work you can win from customers you already have</div></div>`}
  ${L.replace.length ? `<div class="card highlight"><div class="small">Replacement work waiting</div><div class="big-date num">≈ ${money(L.replace.length * (Number(s.avgReplacement) || 0), cur)}</div><div class="small">${L.replace.length} system${L.replace.length > 1 ? "s" : ""} ${esc(s.replaceAge)}+ years old or on R-22</div></div>` : ""}
  ${leadSection("Replace soon", "Quote these before they fail, while the customer can still shop calmly.", L.replace, ({ c, e, a }) => `<div class="item" data-act="open" data-id="${c.id}"><span class="marker bad"></span><div class="body"><div class="title">${nm(c)}</div><div class="sub">${esc(e.type)}${e.brand ? " · " + esc(e.brand) : ""}${a !== null ? ` · ${a} yrs` : ""}${e.refrigerant === "R-22" ? " · R-22" : ""}</div></div><div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="replace" data-eq="${e.id}" aria-label="Message">${icon("message", 20)}</button></div></div>`)}
  ${leadSection(plans().length === 1 ? `Pitch the ${esc(plans()[0].name)}` : "Pitch a maintenance plan", "Recent customers who aren't members. Repeat repair calls are the easiest yes.", L.plan, ({ c, repairs }) => `<div class="item" data-act="open" data-id="${c.id}"><div class="body"><div class="title">${nm(c)}</div><div class="sub">${repairs ? `${repairs} repair call${repairs > 1 ? "s" : ""} in 2 years` : "Recent customer"}</div></div><div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="plan" aria-label="Message">${icon("message", 20)}</button></div></div>`)}
  ${leadSection("Getting old", "Within 3 years of replacement age. Mention it at the next visit.", L.soon, ({ c, e, a }) => `<div class="item" data-act="open" data-id="${c.id}"><span class="marker warn"></span><div class="body"><div class="title">${nm(c)}</div><div class="sub">${esc(e.type)} · ${a} yrs</div></div>${icon("chevron", 18)}</div>`)}
  ${leadSection("Warranty ending", "Offer a check-up so anything covered gets fixed free.", L.warranty, ({ c, e, n }) => `<div class="item" data-act="open" data-id="${c.id}"><div class="body"><div class="title">${nm(c)}</div><div class="sub">${esc(e.type)} · ends in ${n} days</div></div><div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="warranty" data-eq="${e.id}" aria-label="Message">${icon("message", 20)}</button></div></div>`)}
  ${leadSection("Haven't seen in 18+ months", "Win them back with a tune-up.", L.winback, ({ c, lv }) => `<div class="item" data-act="open" data-id="${c.id}"><div class="body"><div class="title">${nm(c)}</div><div class="sub">Last visit ${esc(fmt(lv.date))}</div></div><div class="end"><button class="icon-btn" data-act="msg" data-id="${c.id}" data-tpl="winback" aria-label="Message">${icon("message", 20)}</button></div></div>`)}
  ${!anyLeads ? `<div class="list"><div class="empty">No leads yet. Add equipment with install years to customers and they'll show up here.</div></div>` : ""}
  ${filters.length ? `<section class="section"><div class="section-h"><h2>Filters to bring</h2><span class="muted small">Tune-ups in the next 30 days</span></div><div class="list">${filters.map(([sz, n, who]) => `<div class="item"><div class="body"><div class="title num">${esc(sz)}</div><div class="sub">${esc(who.join(", "))}</div></div><span class="chip num">× ${n}</span></div>`).join("")}</div></section>` : ""}
`;
}
function filterList() {
  const t = today(), m = {};
  for (const c of S.customers) {
    const md = maintDue(c); if (!md || diff(t, md.date) > 30) continue;
    for (const e of c.equipment || []) if (e.filterSize) { const k = e.filterSize.trim(); (m[k] = m[k] || { n: 0, who: [] }).n++; m[k].who.push(c.name.split(/\s+/)[0]); }
  }
  return Object.entries(m).map(([k, v]) => [k, v.n, v.who]).sort((a, b) => b[1] - a[1]);
}

/* ---------------------------------------------------------------- Settings */
function settingsRow(href, ic, title, sub) {
  return `<a class="item link" href="#${href}"><span class="row-ic">${icon(ic, 20)}</span><div class="body"><div class="title">${title}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>${icon("chevron", 18)}</a>`;
}
function viewSettings() {
  const r = S.route;
  if (r === "settings/company") return viewCompany();
  if (r === "settings/team") return viewTeam();
  if (r === "settings/reminders") return viewReminders();
  if (r === "settings/account") return viewAccount();
  if (r === "settings/plans") return viewPlans();
  if (r === "settings/data") return viewData();
  if (r === "settings/import") return viewImport();
  if (r === "settings/quickbooks") return viewQuickbooks();
  if (r === "settings/billing") return viewBilling();
  const roleName = ROLE_NAME[S.role] || "";
  return `<div class="page-h"><h1>Settings</h1></div>
  <section class="section"><div class="list">
    ${canAdmin() ? settingsRow("settings/company", "building", "Company profile", "Logo, colour, contact details") : ""}
    ${canAdmin() ? settingsRow("settings/plans", "wrench", "Maintenance plans", `${plans().length} plan${plans().length === 1 ? "" : "s"}`) : ""}
    ${settingsRow("settings/team", "team", "Team", canAdmin() ? "Add technicians and office staff" : "See who's on the team")}
    ${settingsRow("settings/reminders", "bell", "Reminders & notifications", S.pushOn ? "Notifications on for this phone" : "Morning summary, automatic messages")}
    ${canAdmin() ? settingsRow("settings/quickbooks", "swap", "QuickBooks", qbSummary()) : ""}
    ${canAdmin() ? settingsRow("campaigns", "mail", "Email campaigns", "Send one email to many customers") : ""}
    ${settingsRow("settings/data", "download", "Import & export", canAdmin() ? "Import from QuickBooks, spreadsheets, backup" : "Spreadsheet or full backup")}
    ${canAdmin() ? settingsRow("settings/billing", "card", "Billing", billingSummary()) : ""}
  </div></section>
  <section class="section"><div class="section-h"><h2>Help</h2></div><div class="list">
    <button class="item link" data-act="install"><span class="row-ic">${icon("download", 20)}</span><div class="body"><div class="title">${isPhone() ? "Install on this phone" : "Install the app"}</div><div class="sub">${installSub()}</div></div>${isStandalone() ? `<span class="chip ok">Installed</span>` : icon("chevron", 18)}</button>
    <button class="item link" data-act="tour"><span class="row-ic">${icon("sparkle", 20)}</span><div class="body"><div class="title">App tour</div><div class="sub">A quick walk through the app</div></div>${icon("chevron", 18)}</button>
    <a class="item link" href="/legal/terms.html" target="_blank" rel="noopener"><span class="row-ic">${icon("doc", 20)}</span><div class="body"><div class="title">Terms of Service</div></div>${icon("chevron", 18)}</a>
    <a class="item link" href="/legal/privacy.html" target="_blank" rel="noopener"><span class="row-ic">${icon("shield", 20)}</span><div class="body"><div class="title">Privacy Policy</div></div>${icon("chevron", 18)}</a>
    ${CFG.supportEmail ? `<a class="item link" href="mailto:${esc(CFG.supportEmail)}"><span class="row-ic">${icon("mail", 20)}</span><div class="body"><div class="title">Contact support</div><div class="sub">${esc(CFG.supportEmail)}</div></div>${icon("chevron", 18)}</a>` : ""}
  </div></section>
  <section class="section"><div class="list">
    ${settingsRow("settings/account", "user", esc(S.me ? S.me.name || S.me.email : "Account"), `${esc(S.me ? S.me.email : "")}${roleName ? " · " + roleName : ""}`)}
    ${S.orgs.length > 1 || (S.me && S.me.isAdmin) ? `<button class="item link" data-act="orgs"><span class="row-ic">${icon("swap", 20)}</span><div class="body"><div class="title">Switch company</div><div class="sub">${S.orgs.length} compan${S.orgs.length > 1 ? "ies" : "y"}</div></div>${icon("chevron", 18)}</button>` : ""}
    ${S.me && S.me.isAdmin ? settingsRow("admin", "shield", "Platform admin", "All companies and users") : ""}
  </div></section>
  <div class="center small muted">${esc(PLATFORM)}${DEMO ? " · demo" : ""}</div>`;
}
const backTo = (href, label) => `<a class="back" href="#${href}">${icon("back", 20)}${label}</a>`;

function viewCompany() {
  const o = S.org, s = settings();
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Company profile</h1></div>
  <form class="stack" data-form="company">
  <section class="card"><h3>Brand</h3>
    <label class="field"><span>Company name</span><input type="text" name="name" id="co-name" value="${esc(o.name)}" required></label>
    <div class="field"><span>Logo</span><div class="logo-pick">${o.logo ? `<img src="${esc(o.logo)}" alt="Logo">` : `<div class="logo-empty">${icon("building", 26)}</div>`}<div class="row-btns"><label class="btn sm" for="co-logo">${o.logo ? "Change" : "Upload logo"}</label><input type="file" id="co-logo" accept="image/*" class="hidden">${o.logo ? `<button type="button" class="btn sm quiet" data-act="co-nologo">Remove</button>` : ""}</div></div></div>
    <div class="field"><span>Brand colour</span><div class="swatches">${BRAND_SWATCHES.map((c) => `<button type="button" class="swatch" data-act="co-color" data-c="${c}" style="background:${c}" aria-label="Colour ${c}" aria-pressed="${o.brand_color.toLowerCase() === c}"></button>`).join("")}<label class="swatch custom" aria-label="Pick any colour"><input type="color" id="co-color" value="${esc(o.brand_color)}"></label></div></div></section>
  <section class="card"><h3>Contact</h3>
    <label class="field"><span>Your first name (signs messages)</span><input type="text" name="ownerName" id="co-owner" value="${esc(s.ownerName)}"></label>
    <div class="grid2"><label class="field"><span>Phone</span><input type="tel" name="phone" id="co-phone" value="${esc(o.phone)}"></label>
    <label class="field"><span>Email for replies</span><input type="email" name="email" id="co-email" value="${esc(o.email)}"></label></div>
    <label class="field"><span>Website</span><input type="text" name="website" id="co-web" value="${esc(o.website)}"></label>
    <label class="field"><span>Google review link</span><input type="text" name="review_link" id="co-rev" value="${esc(o.review_link)}" placeholder="https://g.page/r/…"></label></section>
  <section class="card"><h3>Money & leads</h3><div class="grid2">
    <label class="field"><span>Currency</span><select name="currency" id="co-cur">${["CAD", "USD"].map((x) => `<option ${s.currency === x ? "selected" : ""}>${x}</option>`).join("")}</select></label>
    <label class="field"><span>Flag for replacement at</span><select name="replaceAge" id="co-ra">${[10, 12, 15, 18, 20].map((n) => `<option value="${n}" ${Number(s.replaceAge) === n ? "selected" : ""}>${n} years</option>`).join("")}</select></label>
    <label class="field"><span>Average replacement job</span><input type="number" min="0" step="100" name="avgReplacement" id="co-ar" value="${esc(s.avgReplacement)}"></label></div></section>
  <div class="sticky-save"><button class="btn primary block" type="submit">Save changes</button></div></form>`;
}

function viewPlans() {
  const s = settings(), list = plans();
  const count = (p) => S.customers.filter((c) => c.plan && c.plan.active && (c.plan.planId === p.id || (!c.plan.planId && list[0] === p))).length;
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Maintenance plans</h1><div class="muted">What you offer customers for regular tune-ups. Tap a plan to change or remove it.</div></div>
  <button class="btn primary block" data-act="plan-new">${icon("plus", 18)} Add a plan</button>
  <div class="list">${list.map((p) => `<button class="item link" data-act="plan-edit" data-plan="${esc(p.id)}"><span class="row-ic">${icon("wrench", 20)}</span><div class="body"><div class="title">${esc(p.name)}</div><div class="sub wrap">${money(p.price, s.currency)}/yr · every ${esc(p.interval)} months · ${count(p)} member${count(p) === 1 ? "" : "s"}</div></div>${icon("chevron", 18)}</button>`).join("")
    || `<div class="empty">No plans yet. Add one to start signing customers up.</div>`}</div>`;
}
async function savePlans(list) {
  const p0 = list[0];
  await saveOrg({ settings: { ...settings(), plans: list, ...(p0 ? { planName: p0.name, planPrice: p0.price, planInterval: p0.interval } : {}) } });
}
function planMembers(p) { const list = plans(); return S.customers.filter((c) => c.plan && c.plan.active && (c.plan.planId === p.id || (!c.plan.planId && list[0] && list[0].id === p.id))); }
/** Suggested first plan tune-up: one interval after a recent tune-up, otherwise two weeks from today. */
function firstTuneUp(c, p) {
  const lm = lastVisit(c, "Maintenance"), soon = addDays(today(), 14);
  if (lm && p) { const next = addMonths(lm.date, Number(p.interval) || 6); if (next > soon) return next; }
  return soon;
}
function firstTuneUpHint(c, p) {
  const lm = lastVisit(c, "Maintenance");
  return lm && p && addMonths(lm.date, Number(p.interval) || 6) > addDays(today(), 14)
    ? `${p.interval} months after their last tune-up on ${fmt(lm.date)}. Change it if you like.`
    : "Most plans start with a visit, so this is two weeks out. Change it to any date.";
}
function joinPlan(cid, p, date) {
  edit(cid, (c) => {
    c.plan = { active: true, planId: p.id, name: p.name, startDate: c.plan && c.plan.active ? c.plan.startDate : today(), price: Number(p.price) || 0, interval: Number(p.interval) || 6,
      nextDue: validDate(date) ? date : firstTuneUp(c, p) };
    delete c.nextTuneUp;
  });
}

async function loadTeam() { if (!S.org) return; try { S.team = await S.be.team(S.org.id); } catch (e) { S.team = []; toast(e.message); } render(true); }
function viewTeam() {
  const roleName = ROLE_NAME;
  const list = S.team;
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Team</h1><div class="muted">${canAdmin() ? "Admins manage everything. Technicians edit customers. View-only people can look but not change." : "People at " + esc(S.org.name)}</div></div>
  ${canAdmin() ? `<button class="btn primary block" data-act="addmember">${icon("plus", 18)} Add someone</button>` : ""}
  <div class="list">${list === null ? `<div class="empty">Loading…</div>` : list.map((m) => `<div class="item"><span class="avatar">${esc(initials(m.full_name || m.email))}</span>
    <div class="body"><div class="title">${esc(m.full_name || m.email)}${S.me && m.user_id === S.me.id ? ' <span class="chip">You</span>' : ""}</div><div class="sub">${m.pending ? "Invited · hasn't signed up yet" : esc(m.email)}</div></div>
    <div class="end"><span class="chip ${m.role === "admin" ? "acc" : ""}">${roleName[m.role]}</span>${canAdmin() && !(S.me && m.user_id === S.me.id) ? `<button class="icon-btn plain" data-act="member" data-uid="${esc(m.user_id || "")}" data-email="${esc(m.email)}" data-pending="${m.pending ? 1 : ""}" data-token="${esc(m.token || "")}" data-role="${m.role}" aria-label="Manage ${esc(m.email)}">${icon("chevron", 18)}</button>` : ""}</div></div>`).join("")}</div>`;
}

async function loadIntegrations() { if (!S.org) return; try { S.integ = await S.be.integrations(S.org.id); } catch { S.integ = { sms: false, gmail: null }; } render(true); }
function viewReminders() {
  const s = settings(), st = S.status || { channels: {} };
  const gmail = S.integ && S.integ.gmail, platformEmail = st.channels && st.channels.email, sms = S.integ && S.integ.sms;
  const pushAvailable = "PushManager" in window && "serviceWorker" in navigator;
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Reminders</h1></div>
  <section class="section"><div class="section-h"><h2>This phone</h2></div><div class="card">
    <div class="setting"><div class="body"><strong>Morning summary</strong><div class="small muted">${S.pushOn ? "On. You'll get a notification around 7 am." : isIOS() && !isStandalone() ? "Add the app to your home screen first (Share → Add to Home Screen), then turn this on there." : pushAvailable ? "A daily notification with what needs doing." : "This browser can't show notifications."}</div></div>
    <label class="switch"><input type="checkbox" data-act="push-toggle" ${S.pushOn ? "checked" : ""} ${(!pushAvailable || (isIOS() && !isStandalone())) && !S.pushOn ? "disabled" : ""} aria-label="Morning summary"><i></i></label></div>
    ${S.pushOn ? `<button class="btn sm" data-act="push-test">Send a test notification</button>` : ""}</div></section>
  ${canAdmin() ? `<section class="section" data-tour="kinds"><div class="section-h"><h2>Messages to customers</h2></div><div class="card">
    <div class="small muted">Only customers with <strong>Automatic reminders</strong> switched on get these. Each message includes a link to stop them.</div>
    ${autoKindChecks(s, "rm")}
    <label class="field"><span>Send tune-up reminders</span><select id="rm-days">${[7, 10, 14, 21, 30].map((n) => `<option value="${n}" ${Number(s.remindDaysBefore) === n ? "selected" : ""}>${n} days before</option>`).join("")}</select></label>
    <button class="btn primary" data-act="save-kinds">Save</button></div></section>
  <section class="section"><div class="section-h"><h2>How they're sent</h2></div><div class="list">
    <button class="item link" data-act="gmail-setup"><span class="row-ic">${icon("mail", 20)}</span><div class="body"><div class="title">Email</div><div class="sub">${gmail ? "Sending from " + esc(gmail) : platformEmail ? `Sent by ${esc(PLATFORM)} with your company name. Tap to use your own Gmail.` : "Free with your own Gmail. Tap to connect."}</div></div><span class="chip ${gmail || platformEmail ? "ok" : ""}">${gmail || platformEmail ? "On" : "Off"}</span></button>
    <button class="item link" data-act="sms-setup"><span class="row-ic">${icon("message", 20)}</span><div class="body"><div class="title">Text messages</div><div class="sub">${sms ? "Sending from your Android texting phone" : "Free using a spare Android phone. Tap to set up."}</div></div><span class="chip ${sms ? "ok" : ""}">${sms ? "On" : "Off"}</span></button></div></section>
  <section class="section"><div class="section-h"><h2>Run now</h2></div><div class="card"><div class="small muted">Reminders go out by themselves every morning. You can also check or send today's right now.</div>
    <div class="row-btns"><button class="btn" data-act="run" data-dry="1">Preview today's</button><button class="btn" data-act="run">Send now</button></div><div id="runOut"></div></div></section>` : ""}`;
}
function viewAccount() {
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Your account</h1></div>
  <form class="card" data-form="account"><label class="field"><span>Your name</span><input type="text" name="name" id="ac-name" value="${esc(S.me ? S.me.name : "")}"></label>
  <label class="field"><span>Email</span><input type="email" value="${esc(S.me ? S.me.email : "")}" disabled id="ac-email"></label>
  <button class="btn primary" type="submit">Save</button></form>
  <form class="card" data-form="password"><label class="field"><span>New password</span><input type="password" name="password" id="ac-pass" minlength="8" autocomplete="new-password" required></label><button class="btn" type="submit">Change password</button></form>
  <button class="btn block danger" data-act="signout">${icon("logout", 18)} Sign out</button>`;
}
function viewData() {
  return `${backTo("settings", "Settings")}<div class="page-h"><h1>Import & export</h1></div>
  ${canAdmin() ? `<section class="section"><div class="section-h"><h2>Import</h2></div><div class="list">
  <a class="item link" href="#settings/import" data-act="imp-start" data-v="customers"><span class="row-ic">${icon("users", 20)}</span><div class="body"><div class="title">Import customers</div><div class="sub">From QuickBooks Online, QuickBooks Desktop or a spreadsheet</div></div>${icon("chevron", 18)}</a>
  <a class="item link" href="#settings/quickbooks"><span class="row-ic">${icon("swap", 20)}</span><div class="body"><div class="title">Connect QuickBooks Online</div><div class="sub">Keeps customers and invoices in sync automatically</div></div>${icon("chevron", 18)}</a>
  <a class="item link" href="#settings/import" data-act="imp-start" data-v="history"><span class="row-ic">${icon("wrench", 20)}</span><div class="body"><div class="title">Import past invoices</div><div class="sub">Turns them into service history</div></div>${icon("chevron", 18)}</a></div></section>` : ""}
  <section class="section"><div class="section-h"><h2>Export</h2></div>
  <div class="list">
  <button class="item link" data-act="exp-cust"><span class="row-ic">${icon("download", 20)}</span><div class="body"><div class="title">Customers spreadsheet</div><div class="sub">Opens in Excel or Google Sheets</div></div></button>
  <button class="item link" data-act="exp-visits"><span class="row-ic">${icon("download", 20)}</span><div class="body"><div class="title">Service history spreadsheet</div><div class="sub">Every job, date and amount</div></div></button>
  <button class="item link" data-act="exp-json"><span class="row-ic">${icon("download", 20)}</span><div class="body"><div class="title">Full backup</div><div class="sub">Everything, in one file</div></div></button></div></section>
`;
}

/* ---------------------------------------------------------------- Import (QuickBooks or any spreadsheet) */
const IMP_SHOWN = { customers: ["name", "phone", "email", "address", "notes"], history: ["date", "customer", "num", "memo", "amount", "type"] };
function impFields() { return S.imp.kind === "history" ? HISTORY_FIELDS : CUSTOMER_FIELDS; }
/** Re-works the plan whenever the file, a column choice or an option changes. */
function impPlan() {
  const I = S.imp;
  I.off = { chg: new Set(), jchg: new Set() }; I.on = { del: new Set(), jdel: new Set() }; I.more = {};   // choices reset when the plan changes
  if (I.kind === "history") I.plan = planHistory(I.rows, I.headerRow, I.map, S.customers, { dateOrder: I.dateOrder });
  else I.plan = planCustomers(I.rows, I.headerRow, I.map, S.customers);
}
async function impLoad(file) {
  const kind = S.impKind || "customers";
  try {
    const rows = await readFile(file);
    if (!rows.length) throw new Error("That file is empty.");
    const fields = kind === "history" ? HISTORY_FIELDS : CUSTOMER_FIELDS;
    const d = detect(rows, fields);
    if (!Object.keys(d.map).length) throw new Error("We couldn't find column headings like Name, Phone or Email in that file. Check it's the right export, or add a heading row.");
    S.imp = { kind, file: file.name, rows, headerRow: d.headerRow, headers: d.headers, map: d.map, stage: "preview", createMissing: true, showAll: false };
    if (kind === "history") S.imp.dateOrder = guessDateOrder(rows.slice(d.headerRow + 1).map((r) => r[d.map.date]));
    if (kind === "history" && d.map.date === undefined) toast("Pick which column has the date.");
    impPlan(); render(); window.scrollTo(0, 0);
  } catch (e) { toast(e.message || "Couldn't read that file."); }
}
function viewImport() {
  const head = `${backTo("settings/data", "Import & export")}<div class="page-h"><h1>Import</h1><div class="muted">From QuickBooks or any spreadsheet</div></div>`;
  if (!canAdmin()) return head + `<div class="list"><div class="empty">Only company admins can import.</div></div>`;
  if (!writable()) return head + `<div class="list"><div class="empty">${esc(S.org.name)} is read-only right now, so importing is paused.</div></div>`;
  const I = S.imp;
  if (I && I.stage === "running") return head + `<section class="card center-card"><div class="spinner"></div><h3>Importing…</h3><div class="muted">${esc(I.progress || "")}</div><div class="small muted">Keep this screen open.</div></section>`;
  if (I && I.stage === "done") return head + viewImportDone();
  if (I && I.stage === "preview") return head + viewImportPreview();
  const kind = S.impKind || "customers";
  const qboSteps = kind === "history"
    ? ["Go to <strong>Reports</strong> and open <strong>Sales by Customer Detail</strong> (or <strong>Transaction List by Customer</strong>).", "Set the <strong>Report period</strong> to <strong>All Dates</strong>, then <strong>Run report</strong>.", "Click the <strong>Export</strong> icon and choose <strong>Export to Excel</strong>."]
    : ["Go to <strong>Sales → Customers</strong> (or <strong>Customer Hub → Customers</strong>).", "Click the <strong>Export to Excel</strong> icon above the list, next to Print.", "Or, for more columns, go to <strong>Reports → Customer Contact List</strong> and click <strong>Export → Export to Excel</strong>."];
  const qbdSteps = kind === "history"
    ? ["Go to <strong>Reports → Sales → Sales by Customer Detail</strong>.", "Set <strong>Dates</strong> to <strong>All</strong>.", "Click <strong>Excel → Create New Worksheet</strong>, choose <strong>Create a comma separated values (.csv) file</strong>, and save it."]
    : ["Go to <strong>Customers → Customer Center</strong>.", "Click <strong>Excel → Export Customer List</strong>.", "Choose <strong>Create a comma separated values (.csv) file</strong> and save it."];
  const steps = (list) => `<ol class="install-steps">${list.map((t) => `<li>${t}</li>`).join("")}</ol>`;
  return head + `
  <div class="segmented"><a href="#" data-act="imp-kind" data-v="customers" aria-current="${kind === "customers"}">Customers</a><a href="#" data-act="imp-kind" data-v="history" aria-current="${kind === "history"}">Past invoices</a></div>
  <p class="muted pad">${kind === "history" ? "Turns past invoices into service history, so Insights, tune-up dates and replacement leads work straight away. Import your customers first." : "Adds your customer list. Anyone already in " + esc(PLATFORM) + " (same email, phone or name) is matched, not duplicated."}</p>
  <section class="card"><h3>From QuickBooks Online</h3>${steps(qboSteps)}</section>
  <section class="card"><h3>From QuickBooks Desktop</h3>${steps(qbdSteps)}</section>
  <section class="card"><h3>From anything else</h3><p class="muted">Any .csv or .xlsx file with a heading row works, from Excel, Google Sheets, Jobber or Housecall Pro. ${kind === "history" ? "Columns like Date, Customer, Invoice number, Description and Amount." : "Columns like Name, Phone, Email and Address."} You can match the columns yourself on the next screen.</p></section>
  <label class="btn primary block file-btn">${icon("download", 18)} Choose a file (.xlsx or .csv)<input type="file" id="imp-file" accept=".csv,.xlsx,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" class="hidden"></label>
  <div class="small muted pad">The file is read on this device. Nothing is saved until you check the preview and tap Import.</div>`;
}
function impColumnPicker() {
  const I = S.imp, fields = impFields(), shown = IMP_SHOWN[I.kind];
  const keys = Object.keys(fields).filter((k) => I.showAll || shown.includes(k) || I.map[k] !== undefined);
  const sample = (j) => { for (let r = I.headerRow + 1; r < Math.min(I.rows.length, I.headerRow + 30); r++) { const v = String((I.rows[r] || [])[j] ?? "").trim(); if (v) return v.length > 28 ? v.slice(0, 27) + "…" : v; } return ""; };
  const opts = (k) => `<option value="">Not used</option>${I.headers.map((h, j) => `<option value="${j}" ${I.map[k] === j ? "selected" : ""}>${esc(h || `Column ${j + 1}`)}${sample(j) ? ` (e.g. ${esc(sample(j))})` : ""}</option>`).join("")}`;
  return `<section class="card"><div class="setting"><div class="body"><h3>Columns</h3><div class="small muted">We matched these automatically. Change any that look wrong.</div></div></div>
    <div class="imp-map">${keys.map((k) => `<label class="field"><span>${esc(fields[k].label)}</span><select data-imp-col="${k}">${opts(k)}</select></label>`).join("")}</div>
    ${I.kind === "history" && I.map.customer === undefined ? `<div class="small muted">No customer column: each customer is taken from the name line above their invoices, the way QuickBooks lays out this report.</div>` : ""}
    ${I.map.addressLines ? `<div class="small muted">Address: combining ${I.map.addressLines.map((j) => esc(I.headers[j])).join(", ")}</div>` : ""}
    ${I.showAll ? "" : `<button class="btn sm quiet" data-act="imp-showall">Show more fields</button>`}</section>`;
}
const FIELD_LABEL = { name: "Name", phone: "Phone", email: "Email", address: "Address", notes: "Notes", date: "Date", amount: "Amount", summary: "Description" };
function changeLines(fields, c$) {
  const show = (k, v) => (v === "" || v == null ? "<em>blank</em>" : k === "amount" ? money(v, c$) : k === "date" ? esc(fmt(v)) : esc(String(v).length > 60 ? String(v).slice(0, 59) + "…" : v));
  return Object.entries(fields).map(([k, f]) => k === "notes"
    ? `<div class="chg"><span class="muted">Notes:</span> add “${esc(f.added.length > 60 ? f.added.slice(0, 59) + "…" : f.added)}”</div>`
    : `<div class="chg"><span class="muted">${FIELD_LABEL[k]}:</span> ${show(k, f.from)} → <strong>${show(k, f.to)}</strong></div>`).join("");
}
/** A list of ticked/unticked rows for changes or deletions. */
function impChecklist(kind, items, checked, render1, opts = {}) {
  if (!items.length) return "";
  const n = items.filter((_, i) => checked(i)).length;
  return `<section class="section ${opts.danger ? "imp-danger" : ""}"><div class="section-h"><h2>${opts.title}</h2></div>
    ${opts.note ? `<div class="small muted pad">${opts.note}</div>` : ""}
    <div class="list">${items.slice(0, S.imp.more && S.imp.more[kind] ? items.length : 25).map((x, i) => `<label class="item check-item"><input type="checkbox" data-imp-pick="${kind}" data-i="${i}" ${checked(i) ? "checked" : ""}><div class="body">${render1(x)}</div></label>`).join("")}</div>
    ${items.length > 25 && !(S.imp.more && S.imp.more[kind]) ? `<button class="btn sm quiet" data-act="imp-more" data-k="${kind}">Show all ${items.length}</button>` : ""}
    <div class="imp-sel small muted"><span>${n} of ${items.length} selected</span><button class="btn sm quiet" data-act="imp-all" data-k="${kind}" data-v="1">Select all</button><button class="btn sm quiet" data-act="imp-all" data-k="${kind}" data-v="">Select none</button></div></section>`;
}
function viewImportPreview() {
  const I = S.imp, P = I.plan, c$ = settings().currency;
  I.off = I.off || { chg: new Set(), jchg: new Set() }; I.on = I.on || { del: new Set(), jdel: new Set() };
  const top = `<section class="card"><div class="setting"><span class="row-ic">${icon("doc", 20)}</span><div class="body"><strong>${esc(I.file)}</strong><div class="small muted">${I.rows.length - I.headerRow - 1} rows · ${I.kind === "history" ? "past invoices" : "customers"}</div></div><button class="btn sm" data-act="imp-reset">Change file</button></div></section>`;
  if (I.kind === "history") {
    const newJobs = P.matched.length + (I.createMissing ? P.unmatched.reduce((a, u) => a + u.jobs.length, 0) : 0);
    const total = [...P.matched, ...(I.createMissing ? P.unmatched.flatMap((u) => u.jobs) : [])].reduce((a, j) => a + j.amount, 0);
    const nChg = P.changed.length - I.off.jchg.size, nDel = I.on.jdel.size;
    const label = [newJobs ? `add ${newJobs} job${newJobs === 1 ? "" : "s"}` : "", nChg ? `update ${nChg}` : "", nDel ? `delete ${nDel}` : ""].filter(Boolean).join(", ");
    return top + impColumnPicker() + `
    <section class="card"><label class="field"><span>Dates in this file are written</span><select id="imp-dates"><option value="mdy" ${I.dateOrder === "mdy" ? "selected" : ""}>Month first (03/14/2026)</option><option value="dmy" ${I.dateOrder === "dmy" ? "selected" : ""}>Day first (14/03/2026)</option></select></label></section>
    <div class="tiles"><div class="tile"><div class="v">${newJobs}</div><div class="l">new jobs (${money(total, c$)})</div></div><div class="tile"><div class="v">${P.changed.length}</div><div class="l">changed since last import</div></div><div class="tile"><div class="v">${P.already}</div><div class="l">already up to date</div></div><div class="tile ${P.missing.length ? "warn" : ""}"><div class="v">${P.missing.length}</div><div class="l">no longer in the file</div></div></div>
    ${P.unmatched.length ? `<section class="card"><strong>${P.unmatched.length} customer${P.unmatched.length === 1 ? "" : "s"} in this file ${P.unmatched.length === 1 ? "isn't" : "aren't"} in ${esc(PLATFORM)} yet</strong><div class="small muted wrap">${P.unmatched.slice(0, 6).map((u) => esc(u.name)).join(", ")}${P.unmatched.length > 6 ? ` and ${P.unmatched.length - 6} more` : ""}</div>
      <label class="check"><input type="checkbox" id="imp-create" ${I.createMissing ? "checked" : ""}><span>Add them as new customers (name only) with their jobs</span></label></section>` : ""}
    ${P.skippedTypes || P.badDates ? `<div class="small muted pad">${[P.skippedTypes ? `${P.skippedTypes} payments, credits and other non-sales lines skipped` : "", P.badDates ? `${P.badDates} lines skipped because the date couldn't be read${I.dateOrder === "mdy" ? " (try Day first above)" : ""}` : ""].filter(Boolean).join(" · ")}.</div>` : ""}
    ${impChecklist("jchg", P.changed, (i) => !I.off.jchg.has(i), (x) => `<div class="title">${esc(x.customer)}${x.num ? ` · invoice ${esc(x.num)}` : ""}</div>${changeLines(x.fields, c$)}`, { title: "Changed since the last import", note: "Ticked changes are applied. Untick any you want to keep as they are in the app." })}
    ${impChecklist("jdel", P.missing, (i) => I.on.jdel.has(i), (x) => `<div class="title">${esc(x.customer)}</div><div class="sub">${esc(fmt(x.date))} · ${esc(x.summary || "Job")} · ${money(x.amount, c$)}</div>`, { title: "No longer in the file", danger: true, note: `These jobs came from an earlier import, are dated ${esc(fmt(P.from))} to ${esc(fmt(P.to))} (the dates this file covers), and aren't in this file. <strong>Nothing is deleted unless you tick it.</strong> Jobs logged in the app are never listed.` })}
    ${newJobs ? `<section class="section"><div class="section-h"><h2>New jobs</h2></div><div class="list">${[...P.matched, ...(I.createMissing ? P.unmatched.flatMap((u) => u.jobs) : [])].slice(-6).reverse().map((j) => `<div class="item"><div class="body"><div class="title">${esc(j.customer)}</div><div class="sub">${esc(fmt(j.date))} · ${esc(j.type)} · ${esc(j.summary)}</div></div><div class="end num">${money(j.amount, c$)}</div></div>`).join("")}</div></section>` : ""}
    <button class="btn primary block" data-act="imp-run" ${label ? "" : "disabled"}>${label ? label[0].toUpperCase() + label.slice(1) : "Everything is already up to date"}</button>`;
  }
  const nChg = P.changes.length - I.off.chg.size, nDel = I.on.del.size;
  const label = [P.add.length ? `add ${P.add.length} customer${P.add.length === 1 ? "" : "s"}` : "", nChg ? `update ${nChg}` : "", nDel ? `delete ${nDel}` : ""].filter(Boolean).join(", ");
  return top + impColumnPicker() + `
  <div class="tiles"><div class="tile"><div class="v">${P.add.length}</div><div class="l">new customers</div></div><div class="tile"><div class="v">${P.changes.length}</div><div class="l">already here, with changes</div></div><div class="tile"><div class="v">${P.same.length}</div><div class="l">already here, no changes</div></div><div class="tile ${P.missing.length ? "warn" : ""}"><div class="v">${P.missing.length}</div><div class="l">no longer in the file</div></div></div>
  ${P.skipped ? `<div class="small muted pad">${P.skipped} row${P.skipped === 1 ? "" : "s"} with no name skipped.</div>` : ""}
  ${impChecklist("chg", P.changes, (i) => !I.off.chg.has(i), (x) => `<div class="title">${esc(x.name)}</div>${changeLines(x.fields, c$)}`, { title: "Already here, with changes", note: `These customers are already in ${esc(PLATFORM)}. Ticked ones get the new details from the file. Blank cells never erase anything, and notes are added to, not replaced.` })}
  ${impChecklist("del", P.missing, (i) => I.on.del.has(i), (x) => `<div class="title">${esc(x.name)}</div><div class="sub">${esc(x.phone || "No phone")}${x.jobs ? ` · ${x.jobs} job${x.jobs === 1 ? "" : "s"} in their history` : ""}</div>`, { title: "No longer in the file", danger: true, note: `These customers came from an earlier import but aren't in this file. Maybe they were deleted in QuickBooks, or this file is only part of your list. <strong>Nothing is deleted unless you tick it.</strong> Customers added in the app are never listed.` })}
  ${P.add.length ? `<section class="section"><div class="section-h"><h2>New customers</h2><span class="muted small">${P.add.length > 5 ? `first 5 of ${P.add.length}` : ""}</span></div><div class="list">${P.add.slice(0, 5).map((c) => `<div class="item"><span class="avatar">${esc(initials(c.name))}</span><div class="body"><div class="title">${esc(c.name)}</div><div class="sub">${esc([c.phone, c.email].filter(Boolean).join(" · ") || "No phone or email")}</div>${c.address ? `<div class="sub wrap">${esc(c.address)}</div>` : ""}</div></div>`).join("")}</div></section>` : ""}
  <button class="btn primary block" data-act="imp-run" ${label ? "" : "disabled"}>${label ? label[0].toUpperCase() + label.slice(1) : "Everything is already up to date"}</button>`;
}
function viewImportDone() {
  const R = S.imp.result;
  return `<section class="card highlight"><div class="small">Import finished</div><h2 class="big-date">${R.headline}</h2><div class="small" style="opacity:.9">${R.detail}</div></section>
  ${R.due ? `<div class="banner">${icon("calendar", 20)}<div class="body"><strong>${R.due} customer${R.due === 1 ? " is" : "s are"} now due for a tune-up</strong><div class="small">Based on their last tune-up. They're on Today, and you can turn on Automatic reminders for the ones who agree.</div></div></div>` : ""}
  <div class="row-btns"><a class="btn primary" href="#customers">See customers</a><button class="btn" data-act="imp-again">Import another file</button></div>
  ${S.impUndo ? `<section class="card"><div class="setting"><div class="body"><strong>Made a mistake?</strong><div class="small muted">Undo puts everything back the way it was before this import: added customers and jobs are removed, changes are reversed, and deleted ones come back.</div></div><button class="btn sm danger" data-act="imp-undo">Undo import</button></div></section>` : ""}`;
}
/** Saves many customers at once: stores them locally, queues them to sync, then redraws once. */
function saveMany(list) {
  for (const c of list) { const i = S.customers.findIndex((x) => x.id === c.id); if (i >= 0) S.customers[i] = c; else S.customers.push(c); S.outbox[c.id] = { op: "put", c: clone(c) }; }
  saveOutbox(); saveCache(); flush();
}
const newCustomer = (fields, batch) => ({ id: "c_" + rid(), source: "", access: "", ...fields, createdAt: today(), imported: batch, equipment: [], visits: [], followups: [], plan: { active: false } });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
async function impRun() {
  const I = S.imp, P = I.plan, batch = "imp_" + rid();
  if (!DEMO && !navigator.onLine) { toast("Connect to the internet to import."); return; }
  const undo = { batch, created: [], before: [], deleted: [] };
  const touched = new Map();   // id -> working copy, so each customer is saved once
  const work = (id) => { if (!touched.has(id)) { const c = byId(id); if (!c) return null; undo.before.push(clone(c)); touched.set(id, clone(c)); } return touched.get(id); };
  const setProgress = (t) => { I.progress = t; const el = $(".center-card .muted"); if (el) el.textContent = t; };
  I.stage = "running"; render();
  try {
    let created = [], delIds = [], parts = [];
    if (I.kind === "history") {
      const asVisit = (j) => ({ id: rid(), date: j.date, type: j.type, summary: j.summary, notes: j.notes, amount: j.amount, ref: j.ref, batch });
      if (I.createMissing && P.unmatched.length) created = P.unmatched.map((u) => ({ ...newCustomer({ name: u.name, phone: "", email: "", address: "", notes: "", importKey: "sheet:" + u.name.toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim() }, batch), visits: u.jobs.map(asVisit) }));
      for (const j of P.matched) { const c = work(j.customerId); if (c) c.visits = [...(c.visits || []), asVisit(j)]; }
      let nChg = 0, nDel = 0;
      P.changed.forEach((x, i) => { if (I.off.jchg.has(i)) return; const c = work(x.customerId); const v = c && (c.visits || []).find((y) => y.id === x.visitId); if (v) { for (const [k, f] of Object.entries(x.fields)) v[k] = f.to; nChg++; } });
      P.missing.forEach((x, i) => { if (!I.on.jdel.has(i)) return; const c = work(x.customerId); if (c) { c.visits = (c.visits || []).filter((y) => y.id !== x.visitId); nDel++; } });
      const added = P.matched.length + created.reduce((a, c) => a + c.visits.length, 0);
      parts = [added && `${plural(added, "job")} added`, nChg && `${nChg} updated`, nDel && `${nDel} deleted`].filter(Boolean);
      I.result = { headline: parts.join(", ") || "Nothing changed", detail: `${created.length ? `${plural(created.length, "new customer")} added. ` : ""}Insights, tune-up dates and replacement leads now include these jobs.` };
    } else {
      created = P.add.map((c) => newCustomer(c, batch));
      let nChg = 0;
      P.changes.forEach((x, i) => {
        const c = work(x.id); if (!c) return;
        c.importKey = x.importKey;                     // remember them for next time either way
        if (I.off.chg.has(i)) return;
        for (const [k, f] of Object.entries(x.fields)) c[k] = f.to;
        nChg++;
      });
      for (const x of P.same) if (x.relink) { const c = work(x.id); if (c) c.importKey = x.importKey; }
      delIds = P.missing.filter((_, i) => I.on.del.has(i)).map((x) => x.id);
      parts = [created.length && `${plural(created.length, "customer")} added`, nChg && `${nChg} updated`, delIds.length && `${delIds.length} deleted`].filter(Boolean);
      I.result = { headline: parts.join(", ") || "Nothing changed", detail: `${P.same.length ? `${plural(P.same.length, "customer")} already matched exactly. ` : ""}${P.changes.length - nChg > 0 ? `${P.changes.length - nChg} change${P.changes.length - nChg === 1 ? " was" : "s were"} skipped, as you chose. ` : ""}${P.missing.length - delIds.length > 0 ? `${P.missing.length - delIds.length} customer${P.missing.length - delIds.length === 1 ? "" : "s"} not in the file ${P.missing.length - delIds.length === 1 ? "was" : "were"} kept. ` : ""}${created.length ? "Next: import past invoices to bring in their service history." : ""}` };
    }
    if (created.length) { setProgress(`Adding ${plural(created.length, "customer")}…`); const vs = await S.be.importCustomers(S.org.id, created, (d, t) => setProgress(`Adding customers: ${d} of ${t}`)); created.forEach((c) => (c._v = vs[c.id])); S.customers.push(...created); }
    if (delIds.length) {
      setProgress(`Deleting ${plural(delIds.length, "customer")}…`);
      undo.deleted = delIds.map((id) => clone(byId(id))).filter(Boolean);
      await S.be.deleteCustomers(S.org.id, delIds);
      const gone = new Set(delIds); S.customers = S.customers.filter((c) => !gone.has(c.id)); delIds.forEach((id) => { touched.delete(id); delete S.outbox[id]; });
      undo.before = undo.before.filter((c) => !gone.has(c.id));
    }
    saveMany([...touched.values()]);
    undo.created = created.map((c) => c.id);
    I.result.due = I.kind === "history" ? S.customers.filter((c) => { const d = maintDue(c); return d && d.date <= addDays(today(), 30) && (c.visits || []).some((v) => v.batch === batch); }).length : 0;
    S.impUndo = undo; I.stage = "done"; render(true);
  } catch (e) { I.stage = "preview"; render(true); toast(e.message || "The import didn't finish. Nothing was lost; try again."); }
}
async function impUndo() {
  const U = S.impUndo; if (!U) return;
  await busy(async () => {
    if (U.created.length) { await S.be.deleteCustomers(S.org.id, U.created); const gone = new Set(U.created); S.customers = S.customers.filter((c) => !gone.has(c.id)); U.created.forEach((id) => delete S.outbox[id]); }
    if (U.deleted.length) {
      const back = U.deleted.map(({ _v, ...c }) => c);
      const vs = await S.be.importCustomers(S.org.id, back);
      back.forEach((c) => (c._v = vs[c.id])); S.customers.push(...back);
    }
    // put changed customers back as they were, keeping the latest version stamp so the save isn't refused
    saveMany(U.before.map((prev) => { const cur = byId(prev.id); return cur ? { ...prev, _v: cur._v } : null; }).filter(Boolean));
    S.impUndo = null; S.imp = null; toast("Import undone"); render();
  });
}

/* ---------------------------------------------------------------- Email campaigns */
let campPoll = null;
async function loadCampaigns() {
  if (!S.org || !canAdmin()) return;
  try { S.campaigns = await S.be.campaigns(S.org.id); } catch (e) { S.campaigns = S.campaigns || []; }
  const m = S.route.match(/^campaigns\/(?!new)(.+)$/);
  if (m) { try { S.campMsgs = { id: m[1], list: await S.be.campaignMessages(m[1]) }; } catch {} }
  if (S.route.startsWith("campaigns")) render(true);
  clearTimeout(campPoll);
  if ((S.campaigns || []).some((c) => c.status === "sending" || (c.status === "scheduled" && new Date(c.scheduled_at) <= new Date())) && S.route.startsWith("campaigns")) campPoll = setTimeout(loadCampaigns, 10000);
}
const emailReadyHere = () => !!((S.integ && S.integ.gmail) || (S.status && S.status.channels && S.status.channels.email) || DEMO);
const campLimit = () => Number(settings().campaignDailyLimit) || (S.integ && S.integ.gmail ? 400 : 1000);
function campDraft() {
  if (!S.camp) S.camp = { group: "all", mode: "implied", picked: new Set(), q: "", tpl: "blank", subject: TEMPLATES[0].subject, body: TEMPLATES[0].body, when: "now", at: "", previewIdx: 0, showOut: false };
  return S.camp;
}
/** Everyone in the chosen group, split into who gets it and who's left out (and why). */
function campAudience() {
  const D = campDraft(), t = today(), g = groups(t, maintDue, settings()).find((x) => x.id === D.group);
  const pool = S.customers.filter((c) => (!c.example || DEMO) && (D.group === "custom" ? D.picked.has(c.id) : g.test(c)));
  const yes = [], out = {};
  for (const c of pool) { const st = emailStatus(c, t, D.mode); if (st.ok) yes.push(c); else (out[st.why] = out[st.why] || []).push(c); }
  yes.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { yes, out, pool };
}
function viewCampaigns() {
  const head = `${backTo("customers", "Customers")}<div class="page-h"><h1>Email campaigns</h1><div class="muted">Send one email to many customers at once</div></div>`;
  if (!canAdmin()) return head + `<div class="list"><div class="empty">Only company admins can send campaigns.</div></div>`;
  const list = S.campaigns;
  const chip = (c) => ({ scheduled: new Date(c.scheduled_at) > new Date() ? ["Scheduled", "acc"] : ["Starting", "acc"], sending: ["Sending", "warn"], sent: ["Sent", "ok"], cancelled: ["Cancelled", ""] }[c.status] || [c.status, ""]);
  return head + `${writable() ? `<a class="btn primary block" href="#campaigns/new" data-act="camp-new">${icon("mail", 18)} New email</a>` : ""}
  <section class="section"><div class="list">${list === undefined ? `<div class="empty">Loading…</div>` : list.map((c) => { const [l, k] = chip(c);
    return `<a class="item link" href="#campaigns/${c.id}"><span class="row-ic">${icon("send", 20)}</span><div class="body"><div class="title">${esc(c.subject)}</div><div class="sub">${c.status === "scheduled" ? `For ${esc(fmtWhen(c.scheduled_at))}` : `${c.sent} of ${c.total} sent`}${c.failed ? ` · ${c.failed} failed` : ""} · ${esc(fmtIso(c.created_at))}</div></div><span class="chip ${k}">${l}</span></a>`; }).join("") || `<div class="empty">No campaigns yet. Try a fall tune-up reminder to everyone due.</div>`}</div></section>
  <div class="small muted pad">Every email includes your company details and an unsubscribe link, as Canada's anti-spam law requires. People who unsubscribe are never emailed again.</div>`;
}
const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function viewCampaignNew() {
  const D = campDraft(), A = campAudience(), org = S.org, s = settings();
  const head = `${backTo("campaigns", "Email campaigns")}<div class="page-h"><h1>New email</h1></div>`;
  if (!canAdmin() || !writable()) return head + `<div class="list"><div class="empty">${!canAdmin() ? "Only company admins can send campaigns." : `${esc(org.name)} is read-only right now.`}</div></div>`;
  const G = groups(today(), maintDue, s);
  const outN = Object.values(A.out).reduce((a, l) => a + l.length, 0);
  const prev = A.yes[Math.min(D.previewIdx, Math.max(0, A.yes.length - 1))];
  const r = renderEmail({ subject: D.subject, body: D.body }, prev || { name: "Sample Customer" }, { ...org, settings: s }, { maintDue });
  const days = Math.ceil(A.yes.length / campLimit());
  const ready = emailReadyHere() && s.mailingAddress && A.yes.length && D.subject.trim() && D.body.trim() && (D.when === "now" || D.at);
  const custom = D.group === "custom" ? (() => {
    const q = D.q.toLowerCase(), all = S.customers.filter((c) => (!c.example || DEMO) && (!q || `${c.name} ${c.email}`.toLowerCase().includes(q))).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return `<div class="search">${icon("search", 18)}<input type="search" id="camp-q" placeholder="Find customers" value="${esc(D.q)}"></div>
    <div class="list camp-pick">${all.slice(0, 200).map((c) => { const st = emailStatus(c, today(), D.mode); return `<label class="item check-item ${st.ok ? "" : "dim"}"><input type="checkbox" data-camp-pick="${c.id}" ${D.picked.has(c.id) ? "checked" : ""} ${st.ok ? "" : "disabled"}><div class="body"><div class="title">${esc(c.name)}</div><div class="sub">${esc(st.ok ? c.email : WHY_LABEL[st.why])}</div></div></label>`; }).join("")}</div>`;
  })() : "";
  return head + `
  ${emailReadyHere() ? "" : `<div class="banner bad">${icon("mail", 20)}<div class="body"><strong>Connect an email account first</strong><div class="small">Campaigns are sent from your company's email.</div></div><a class="btn sm primary" href="#settings/reminders">Set up</a></div>`}
  ${s.mailingAddress ? "" : `<form class="card" data-form="camp-address"><strong>Your business mailing address</strong><div class="small muted">Canada's anti-spam law requires it at the bottom of every marketing email. You only need to add it once.</div>
    <label class="field"><span>Mailing address</span><input name="addr" id="camp-addr" required placeholder="123 Main St, Barrie, ON L4M 1A1"></label><button class="btn primary sm" type="submit">Save address</button></form>`}

  <section class="card"><h3>1. Who gets it</h3>
    <div class="chips wrap">${G.map((g) => `<button data-act="camp-group" data-v="${g.id}" aria-pressed="${D.group === g.id}">${esc(g.label)}</button>`).join("")}</div>
    ${custom}
    <div class="camp-count"><span class="big-date num">${A.yes.length}</span><span>${A.yes.length === 1 ? "customer will get it" : "customers will get it"}</span></div>
    ${outN ? `<button class="btn sm quiet" data-act="camp-out">${D.showOut ? "Hide" : "Show"} ${outN} left out</button>${D.showOut ? `<div class="small">${Object.entries(A.out).map(([why, l]) => `<div class="camp-out"><strong>${esc(WHY_LABEL[why])}:</strong> ${l.slice(0, 8).map((c) => esc(c.name)).join(", ")}${l.length > 8 ? ` and ${l.length - 8} more` : ""}</div>`).join("")}</div>` : ""}` : ""}
    <details class="camp-rules"><summary class="small">Who are we allowed to email?</summary>
      <label class="check"><input type="radio" name="camp-mode" value="implied" ${D.mode === "implied" ? "checked" : ""}><span>Customers who agreed to reminders, had a job in the last 2 years, or were added in the last 6 months <span class="muted">(Canadian anti-spam law allows this)</span></span></label>
      <label class="check"><input type="radio" name="camp-mode" value="express" ${D.mode === "express" ? "checked" : ""}><span>Only customers who agreed to reminders</span></label>
      <div class="small muted">People who unsubscribed are never included, whichever you pick.</div></details>
  </section>

  <section class="card"><h3>2. Your message</h3>
    <label class="field"><span>Start from</span><select id="camp-tpl">${TEMPLATES.map((t) => `<option value="${t.id}" ${D.tpl === t.id ? "selected" : ""}>${esc(t.label)}</option>`).join("")}</select></label>
    <label class="field"><span>Subject</span><input id="camp-subject" maxlength="150" value="${esc(D.subject)}" placeholder="What's it about?"></label>
    <label class="field"><span>Message</span><textarea id="camp-body" rows="10">${esc(D.body)}</textarea></label>
    <div class="small muted">Tap to add personal details, filled in for each customer:</div>
    <div class="chips wrap">${TAGS.map((t) => `<button type="button" data-act="camp-tag" data-v="${t}">{${t}}</button>`).join("")}</div>
  </section>

  <section class="card"><div class="setting"><div class="body"><h3>3. Preview</h3><div class="small muted">${prev ? `As ${esc(prev.name)} will see it` : "Pick some customers to preview"}</div></div>
    ${A.yes.length > 1 ? `<span class="row-btns"><button class="icon-btn plain" data-act="camp-prev" data-v="-1" aria-label="Previous customer">${icon("back", 18)}</button><button class="icon-btn plain" data-act="camp-prev" data-v="1" aria-label="Next customer">${icon("chevron", 18)}</button></span>` : ""}</div>
    <div class="camp-preview"><div class="camp-meta"><span class="muted">From</span> ${esc(org.name)}${S.integ && S.integ.gmail ? ` &lt;${esc(S.integ.gmail)}&gt;` : ""}<br><span class="muted">Subject</span> <strong>${esc(r.subject || "(no subject)")}</strong></div><pre>${esc(r.text)}</pre></div>
    <button class="btn sm" data-act="camp-test" ${emailReadyHere() && D.subject.trim() ? "" : "disabled"}>${icon("send", 16)} Send me a test</button>
  </section>

  <section class="card"><h3>4. When</h3>
    <label class="check"><input type="radio" name="camp-when" value="now" ${D.when === "now" ? "checked" : ""}><span>Send now</span></label>
    <label class="check"><input type="radio" name="camp-when" value="later" ${D.when === "later" ? "checked" : ""}><span>Schedule for later</span></label>
    ${D.when === "later" ? `<label class="field"><span>Date and time</span><input type="datetime-local" id="camp-at" value="${esc(D.at)}"></label>` : ""}
    <div class="small muted">Sent one at a time${S.integ && S.integ.gmail ? ` from ${esc(S.integ.gmail)}` : ""}, up to ${campLimit()} a day${days > 1 ? `, so this will take about ${days} days` : ""}.${S.integ && S.integ.gmail ? " Gmail allows about 500 a day (2,000 with Google Workspace)." : ""}</div>
  </section>
  <button class="btn primary block" data-act="camp-send" ${ready ? "" : "disabled"}>${D.when === "later" && D.at ? `Schedule for ${A.yes.length} customer${A.yes.length === 1 ? "" : "s"}` : `Send to ${A.yes.length} customer${A.yes.length === 1 ? "" : "s"}`}</button>`;
}
function viewCampaign(id) {
  const c = (S.campaigns || []).find((x) => x.id === id);
  const head = `${backTo("campaigns", "Email campaigns")}`;
  if (!c) return head + `<div class="empty">${S.campaigns === undefined ? "Loading…" : "Campaign not found."}</div>`;
  const msgs = S.campMsgs && S.campMsgs.id === id ? S.campMsgs.list : null;
  const F = S.campFilter || "all", label = { queued: "Waiting", sent: "Sent", failed: "Failed", skipped: "Skipped" };
  const shown = (msgs || []).filter((m) => F === "all" || m.status === F);
  const done = c.sent + c.failed + c.skipped, pct = c.total ? Math.round((done / c.total) * 100) : 0;
  const live = c.status === "sending" || c.status === "scheduled";
  return head + `<div class="page-h"><h1>${esc(c.subject)}</h1><div class="muted">${esc(c.audience || "")}${c.audience ? " · " : ""}created ${esc(fmtIso(c.created_at))}</div></div>
  ${c.last_error && live ? `<div class="banner warn">${icon("mail", 20)}<div class="body"><strong>Sending is paused</strong><div class="small">${esc(c.last_error)}</div></div></div>` : ""}
  <section class="card"><div class="setting"><div class="body"><strong>${c.status === "scheduled" && new Date(c.scheduled_at) > new Date() ? `Scheduled for ${esc(fmtWhen(c.scheduled_at))}` : c.status === "sending" || c.status === "scheduled" ? "Sending…" : c.status === "sent" ? `Finished ${esc(fmtWhen(c.finished_at))}` : "Cancelled"}</strong>
    <div class="small muted">${c.sent} sent · ${c.failed} failed · ${c.skipped} skipped · ${c.total - done} waiting</div></div>${live ? `<button class="btn sm danger" data-act="camp-cancel" data-id="${c.id}">Cancel</button>` : ""}</div>
    <div class="progress"><i style="width:${pct}%"></i></div>
    ${live && c.total - done > campLimit() ? `<div class="small muted">Up to ${campLimit()} go out a day, so the rest will follow over the next few days.</div>` : ""}</section>
  <div class="row-btns"><button class="btn" data-act="camp-dup" data-id="${c.id}">${icon("copy", 16)} Use again</button></div>
  <details class="card"><summary><strong>The message</strong></summary><pre class="camp-body">${esc(c.body)}</pre></details>
  <section class="section"><div class="section-h"><h2>Recipients</h2></div>
    <div class="chips">${["all", "sent", "failed", "skipped", "queued"].map((k) => `<button data-act="camp-filter" data-v="${k}" aria-pressed="${F === k}">${k === "all" ? "All" : label[k]}</button>`).join("")}</div>
    <div class="list">${msgs === null ? `<div class="empty">Loading…</div>` : shown.slice(0, 300).map((m) => `<div class="item"><div class="body"><div class="title">${esc(m.name || m.email)}</div><div class="sub">${esc(m.email)}${m.error ? ` · ${esc(m.error)}` : ""}${m.sent_at ? ` · ${esc(fmtWhen(m.sent_at))}` : ""}</div></div><span class="chip ${m.status === "sent" ? "ok" : m.status === "failed" ? "bad" : ""}">${label[m.status]}</span></div>`).join("") || `<div class="empty small">None here.</div>`}</div></section>`;
}
async function campSend() {
  const D = campDraft(), A = campAudience();
  const at = D.when === "later" && D.at ? new Date(D.at) : null;
  if (at && at < new Date()) { toast("Pick a time in the future."); return; }
  const audience = D.group === "custom" ? "Chosen customers" : groups(today(), maintDue, settings()).find((g) => g.id === D.group).label;
  const id = await S.be.createCampaign(S.org.id, { name: audience, subject: D.subject.trim(), body: D.body.trim(), audience, scheduledAt: at ? at.toISOString() : null,
    recipients: A.yes.map((c) => ({ customer_id: c.id, email: String(c.email).trim(), name: c.name })) });
  if (!at) S.be.startCampaign(S.org.id, id).catch(() => {});
  S.camp = null; toast(at ? `Scheduled for ${fmtWhen(at.toISOString())}` : "Sending now. You can leave this screen.");
  await loadCampaigns(); go(`campaigns/${id}`);
}
/* ---------------------------------------------------------------- QuickBooks Online sync */
let qbPoll = null;
async function loadQb(poll) {
  if (!S.org || !canAdmin()) return;
  try { S.qb = await S.be.qbStatus(S.org.id); } catch { S.qb = S.qb || null; }
  if (S.route === "settings/quickbooks" || S.route === "settings") render(true);
  // While a sync is running (e.g. right after connecting), check back until it's done and pull in the new data.
  clearTimeout(qbPoll);
  if (S.qb && (S.qb.syncing || poll) && S.route === "settings/quickbooks") qbPoll = setTimeout(async () => { await loadQb(false); if (S.qb && !S.qb.syncing) refresh(true); }, 3000);
}
const qbReview = () => {
  const custs = S.customers.filter((c) => c.qbDeleted);
  const jobs = S.customers.flatMap((c) => (c.visits || []).filter((v) => v.qbDeleted && !c.qbDeleted).map((v) => ({ c, v })));
  return { custs, jobs, n: custs.length + jobs.length };
};
function qbSummary() {
  const q = S.qb;
  if (!q) return "Not connected";
  if (q.status === "expired") return "Needs reconnecting";
  if (q.status === "error") return "Last sync had a problem";
  const r = qbReview().n;
  return `${esc(q.company_name || "Connected")}${q.last_sync_at ? ` · synced ${ago(q.last_sync_at)}` : " · first sync running"}${r ? ` · ${r} to review` : ""}`;
}
function viewQuickbooks() {
  const head = `${backTo("settings", "Settings")}<div class="page-h"><h1>QuickBooks</h1><div class="muted">Keep ${esc(PLATFORM)} in step with QuickBooks Online automatically</div></div>`;
  if (!canAdmin()) return head + `<div class="list"><div class="empty">Only company admins can manage QuickBooks.</div></div>`;
  const q = S.qb, off = !DEMO && S.status && S.status.quickbooks === false;
  const how = `<section class="card"><h3>How it works</h3><ul class="plain-list">
      <li>${icon("check", 16)}<span>Customers and their invoices and sales receipts come into ${esc(PLATFORM)} as customers and jobs. Anyone already here is matched, not duplicated.</span></li>
      <li>${icon("check", 16)}<span>Changes in QuickBooks show up here within a minute or two, and everything is double-checked every night.</span></li>
      <li>${icon("check", 16)}<span>A blank field in QuickBooks never erases anything here, and notes are added to, not replaced.</span></li>
      <li>${icon("check", 16)}<span>Nothing is deleted automatically. If a customer or invoice is deleted in QuickBooks, it's listed here for you to approve.</span></li>
      <li>${icon("check", 16)}<span>${esc(PLATFORM)} only reads from QuickBooks. It never changes anything in your books.</span></li></ul></section>`;
  if (!q) {
    if (off) return head + how + `<section class="card"><strong>Not switched on yet</strong><div class="small muted">The QuickBooks connection hasn't been set up for ${esc(PLATFORM)} yet.${S.me && S.me.isAdmin ? " Run <code>npm run setup</code> with your Intuit keys." : " Contact support."}</div></section>`;
    return head + how + `<button class="btn block qb-btn" data-act="qb-connect">${qbLogo()} Connect to QuickBooks</button>
      <div class="small muted pad">You'll sign in to QuickBooks and choose your company. You can disconnect anytime. Using QuickBooks Desktop? Use <a href="#settings/import" data-act="imp-start" data-v="customers">Import</a> instead.</div>`;
  }
  const R = qbReview(), lr = q.last_result;
  const state = q.status === "expired"
    ? `<div class="banner bad">${icon("shield", 20)}<div class="body"><strong>QuickBooks needs reconnecting</strong><div class="small">The connection expired, which happens now and then for security. Nothing was lost.</div></div><button class="btn sm primary" data-act="qb-connect">Reconnect</button></div>`
    : q.status === "error" ? `<div class="banner warn">${icon("clock", 20)}<div class="body"><strong>The last sync had a problem</strong><div class="small">${esc(q.last_error || "")} It will try again automatically.</div></div></div>` : "";
  const review = R.n ? `<section class="section imp-danger"><div class="section-h"><h2>Deleted in QuickBooks</h2></div>
    <div class="small muted pad">These were deleted or made inactive in QuickBooks. Choose whether to delete them here too, or keep them (they'll stay in ${esc(PLATFORM)} and stop syncing).</div>
    <div class="list">${R.custs.map((c) => `<div class="item"><span class="avatar">${esc(initials(c.name))}</span><div class="body"><a class="title" href="#c/${c.id}">${esc(c.name)}</a><div class="sub wrap">Customer · ${plural((c.visits || []).length, "job")} in their history</div></div><div class="end row-btns"><button class="btn sm" data-act="qb-keep" data-id="${c.id}">Keep</button><button class="btn sm danger" data-act="qb-del" data-id="${c.id}">Delete</button></div></div>`).join("")}
      ${R.jobs.map(({ c, v }) => `<div class="item"><div class="body"><div class="title">${esc(c.name)}</div><div class="sub wrap">Job · ${esc(fmt(v.date))} · ${esc(v.summary || "")} · ${money(v.amount, settings().currency)}</div></div><div class="end row-btns"><button class="btn sm" data-act="qb-keep" data-id="${c.id}" data-v="${v.id}">Keep</button><button class="btn sm danger" data-act="qb-del" data-id="${c.id}" data-v="${v.id}">Delete</button></div></div>`).join("")}</div>
    ${R.n > 1 ? `<div class="imp-sel small muted"><span>${R.n} to review</span><button class="btn sm quiet" data-act="qb-keep-all">Keep all</button><button class="btn sm quiet danger-text" data-act="qb-del-all">Delete all</button></div>` : ""}</section>` : "";
  const changes = (q.changes || []).slice(0, 15);
  const kindLabel = { added: "Added", updated: "Updated", flagged: "Deleted in QuickBooks" };
  return head + state + `
  <section class="card"><div class="setting"><span class="row-ic qb-mark">${qbLogo()}</span><div class="body"><strong>${esc(q.company_name || "QuickBooks company")}</strong>${q.environment === "sandbox" ? ' <span class="chip warn">Sandbox</span>' : ""}
    <div class="small muted">${q.syncing ? "Syncing now…" : q.last_sync_at ? `Last synced ${ago(q.last_sync_at)}` : "First sync starting…"}${q.connected_at ? ` · connected ${fmtIso(q.connected_at)}` : ""}</div></div>
    <button class="btn sm" data-act="qb-sync" ${q.syncing || q.status === "expired" ? "disabled" : ""}>${q.syncing ? "Syncing…" : "Sync now"}</button></div>
    ${lr ? `<div class="small muted">Last sync: ${[lr.added && `${plural(lr.added, "customer")} added`, lr.updated && `${lr.updated} updated`, lr.jobsAdded && `${plural(lr.jobsAdded, "job")} added`, lr.jobsUpdated && `${plural(lr.jobsUpdated, "job")} updated`, (lr.flagged || lr.jobsFlagged) && `${(lr.flagged || 0) + (lr.jobsFlagged || 0)} to review`].filter(Boolean).join(", ") || "everything was already up to date"}.</div>` : ""}</section>
  ${review}
  <section class="section"><div class="section-h"><h2>Recent changes from QuickBooks</h2></div><div class="list">${changes.map((x) => `<div class="item"><div class="body"><div class="title">${esc(x.name)}</div><div class="sub">${kindLabel[x.kind] || x.kind}${x.fields ? `: ${x.fields.map((f) => FIELD_LABEL[f] || f).join(", ").toLowerCase()}` : ""} · ${esc(ago(x.at))}</div></div></div>`).join("") || `<div class="empty small">Changes will show up here as they come in.</div>`}</div></section>
  ${how}
  ${(q.error_log || []).length ? `<details class="card qb-log"><summary><strong>Problem log</strong> <span class="small muted">(${q.error_log.length}) for support</span></summary>
    <div class="small muted">If QuickBooks support asks, copy these. The intuit_tid lets Intuit find the exact request.</div>
    <pre>${esc(q.error_log.map((x) => `${x.at}  ${x.status || ""} ${x.path || ""}  intuit_tid=${x.intuit_tid || "-"}  ${x.message}`).join("\n"))}</pre>
    <button class="btn sm" data-act="qb-copylog">Copy log</button></details>` : ""}
  <button class="btn block danger" data-act="qb-disconnect">Disconnect QuickBooks</button>`;
}
const qbLogo = () => icon("swap", 20);   // a neutral icon: Intuit doesn't allow look-alike QuickBooks logos
function qbResolve(cid, vid, del) {
  if (!vid) { if (del) removeCustomer(cid); else edit(cid, (c) => { delete c.qbDeleted; delete c.importKey; }); return; }
  edit(cid, (c) => { if (del) c.visits = (c.visits || []).filter((v) => v.id !== vid); else { const v = (c.visits || []).find((x) => x.id === vid); if (v) { delete v.qbDeleted; delete v.ref; } } });
}
/* ---------------------------------------------------------------- Billing (each company) */
async function loadBilling() {
  if (!S.org) return;
  try {
    const b = await S.be.billingStatus(S.org.id);
    if (!b) return;
    S.bill = b; LS.set("inf_bill_" + S.org.id, b);
    if (b.state === "disabled" && !isPlatformAdmin()) { S.screen = "disabled"; render(); return; }
    if (S.screen === "disabled" && b.state !== "disabled") S.screen = "app";
    if (S.screen === "app") render(true);
  } catch {}
}
const cur = () => ((S.bill && S.bill.pricing && S.bill.pricing.currency) || (S.pricing && S.pricing.currency) || "cad").toUpperCase();
const cents = (c, currency) => (Number(c || 0) / 100).toLocaleString(undefined, { style: "currency", currency: currency || cur(), minimumFractionDigits: Number(c) % 100 ? 2 : 0 });
const daysUntil = (d) => Math.ceil((new Date(d).getTime() - Date.now()) / 86400000);
const fmtIso = (d) => (d ? fmt(String(d).slice(0, 10)) : "");
function billingSummary() {
  const b = S.bill; if (!b) return "Plan and payment";
  if (b.state === "free") return "Free account";
  if (b.state === "trial") return `Free trial · ${Math.max(0, daysUntil(b.trial_ends_at))} days left`;
  if (b.state === "grace") return "Payment failed · update your card";
  if (b.state === "locked") return "Read-only · choose a plan";
  if (b.cancel_at_period_end) return `Ends ${fmtIso(b.current_period_end)}`;
  return `${b.interval === "year" ? "Yearly" : "Monthly"}${b.current_period_end ? " · renews " + fmtIso(b.current_period_end) : ""}`;
}
/** Price for the whole team on a monthly or yearly plan, in cents. */
function teamPrice(p, interval, members) {
  const extra = Math.max(0, Number(members || 1) - Number(p.included_users || 3));
  const base = interval === "year" ? p.base_year : p.base_month, seat = interval === "year" ? p.seat_year : p.seat_month;
  return { total: Number(base) + extra * Number(seat), base: Number(base), seat: Number(seat), extra };
}
function billingBanner() {
  const b = S.bill; if (!b || !S.org) return "";
  const admin = canAdmin(), billingPage = S.route === "settings/billing";
  if (billingPage || S.route.startsWith("admin")) return "";
  const go = (label) => (admin && !billingPage ? `<a class="btn sm primary" href="#settings/billing">${label}</a>` : "");
  if (b.state === "trial" && daysUntil(b.trial_ends_at) <= 7 && !b.subscribed) {
    const d = Math.max(0, daysUntil(b.trial_ends_at));
    return `<div class="banner warn">${icon("clock", 20)}<div class="body"><strong>Your free trial ends ${d <= 1 ? "tomorrow" : `in ${d} days`}</strong><div class="small">${admin ? "Choose monthly or yearly to keep everything running." : "Ask your company admin to choose a plan."}</div></div>${go("Choose a plan")}</div>`;
  }
  if (b.state === "grace") return `<div class="banner bad">${icon("card", 20)}<div class="body"><strong>We couldn't take your last payment</strong><div class="small">${admin ? `Update your card by ${fmtIso(b.grace_ends_at)} to keep making changes.` : `Ask your company admin to update the card by ${fmtIso(b.grace_ends_at)}.`}</div></div>${admin ? `<button class="btn sm primary" data-act="portal">Update card</button>` : ""}</div>`;
  if (b.state === "locked") return `<div class="banner bad">${icon("shield", 20)}<div class="body"><strong>${esc(S.org.name)} is read-only</strong><div class="small">Your data is safe and you can still look things up and export, but changes and automatic reminders are paused.${admin ? "" : " Ask your company admin to sort out billing."}</div></div>${go(b.subscribed ? "Fix billing" : "Choose a plan")}</div>`;
  if (b.cancel_at_period_end && b.state === "active") return `<div class="banner">${icon("calendar", 20)}<div class="body"><strong>Your subscription ends ${fmtIso(b.current_period_end)}</strong><div class="small">After that ${esc(S.org.name)} becomes read-only.</div></div>${admin ? `<button class="btn sm" data-act="portal">Keep it</button>` : ""}</div>`;
  return "";
}
function viewBilling() {
  const b = S.bill, p = (b && b.pricing) || S.pricing;
  const head = `${backTo("settings", "Settings")}<div class="page-h"><h1>Billing</h1></div>`;
  if (!b || !p) return head + `<div class="list"><div class="empty">Loading…</div></div>`;
  const members = b.members || 1, m = teamPrice(p, "month", members), y = teamPrice(p, "year", members);
  const saving = m.total * 12 - y.total;
  const ready = DEMO || !(S.status && S.status.billing === false);
  const status = {
    free: [`Free account`, `${esc(S.org.name)} is on a free account. There's nothing to pay.`, "ok"],
    trial: [`Free trial`, `${Math.max(0, daysUntil(b.trial_ends_at))} days left (until ${fmtIso(b.trial_ends_at)}). Choose a plan anytime: unused trial days carry over and you won't be charged until the trial ends.`, "acc"],
    active: [b.cancel_at_period_end ? "Cancelled" : `${b.interval === "year" ? "Yearly" : "Monthly"} plan`, b.cancel_at_period_end ? `Access continues until ${fmtIso(b.current_period_end)}.` : `Renews ${fmtIso(b.current_period_end)}${b.status === "trialing" ? " (your first payment is taken when the trial ends)" : ""}.`, "ok"],
    grace: [`Payment failed`, `Update your card by ${fmtIso(b.grace_ends_at)}. Until then everything keeps working.`, "warn"],
    locked: [`Read-only`, b.subscribed ? "Payment is overdue. Update your card to unlock right away." : "Your trial has ended. Choose a plan to pick up where you left off: nothing has been deleted.", "bad"],
  }[b.state] || ["", "", ""];
  const plan = (interval, t) => `<button class="plan-card ${interval === "year" ? "best" : ""}" data-act="subscribe" data-interval="${interval}" ${ready ? "" : "disabled"}>
      ${interval === "year" && saving > 0 ? `<span class="chip ok">Save ${cents(saving)}</span>` : ""}
      <span class="plan-name">${interval === "year" ? "Yearly" : "Monthly"}</span>
      <span class="plan-price num">${cents(t.total)}<span class="per">/${interval === "year" ? "year" : "month"}</span></span>
      <span class="small muted">${cents(t.base)} for up to ${p.included_users} users${t.extra ? ` + ${t.extra} extra × ${cents(t.seat)}` : ""}</span>
      <span class="btn primary block">${b.state === "trial" ? "Start plan" : "Choose"} ${interval === "year" ? "yearly" : "monthly"}</span></button>`;
  let body = `<section class="card"><div class="setting"><div class="body"><div class="row-btns"><strong class="big-label">${status[0]}</strong>${status[2] ? `<span class="chip ${status[2]}">${b.state === "trial" ? "Trial" : b.state === "active" ? "Active" : b.state === "grace" ? "Action needed" : b.state === "locked" ? "Locked" : "Free"}</span>` : ""}</div><div class="small muted" style="margin-top:4px">${status[1]}</div></div></div>
    <div class="small muted">Team: ${members} user${members === 1 ? "" : "s"} · ${p.included_users} included${members > p.included_users ? `, ${members - p.included_users} extra` : ""}</div></section>`;
  if (b.state !== "free" && !b.subscribed) {
    body += `<section class="section"><div class="section-h"><h2>Choose a plan</h2></div><div class="plan-grid">${plan("month", m)}${plan("year", y)}</div>
      <div class="small muted pad">Prices in ${cur()}. Extra users are ${cents(p.seat_month)}/month or ${cents(p.seat_year)}/year each, adjusted automatically as your team changes. Cancel anytime.${ready ? "" : " Online payment isn't switched on yet. Contact support."}</div></section>`;
  }
  if (b.subscribed) {
    const other = b.interval === "year" ? "month" : "year";
    body += `<section class="section"><div class="list">
      <button class="item link" data-act="portal"><span class="row-ic">${icon("card", 20)}</span><div class="body"><div class="title">Payment method & invoices</div><div class="sub">Update your card, download receipts</div></div>${icon("chevron", 18)}</button>
      <button class="item link" data-act="switch-interval" data-interval="${other}"><span class="row-ic">${icon("swap", 20)}</span><div class="body"><div class="title">Switch to ${other === "year" ? "yearly" : "monthly"}</div><div class="sub">${other === "year" ? `${cents(y.total)}/year${saving > 0 ? `, save ${cents(saving)}` : ""}` : `${cents(m.total)}/month`}</div></div>${icon("chevron", 18)}</button>
      <button class="item link" data-act="portal"><span class="row-ic">${icon("x", 20)}</span><div class="body"><div class="title">${b.cancel_at_period_end ? "Keep my subscription" : "Cancel subscription"}</div><div class="sub">${b.cancel_at_period_end ? "Undo the cancellation" : "You keep access until the end of the period you've paid for"}</div></div>${icon("chevron", 18)}</button>
    </div><div class="small muted pad">Payments are handled securely by Stripe. ${esc(PLATFORM)} never sees your card number.</div></section>`;
  }
  return head + body;
}
function viewTerms() {
  return `<div class="login"><div class="card"><div class="login-logo">${logoMark()}<h1>${S.me && S.me.termsVersion ? "We've updated our terms" : "One last thing"}</h1></div>
  <p class="muted">Please read and accept the <a href="/legal/terms.html" target="_blank" rel="noopener">Terms of Service</a> and <a href="/legal/privacy.html" target="_blank" rel="noopener">Privacy Policy</a> to use ${esc(PLATFORM)}.</p>
  <label class="check consent"><input type="checkbox" id="t-agree"><span>I've read and agree to the Terms of Service and Privacy Policy.</span></label>
  <button class="btn primary block" data-act="accept-terms">Accept and continue</button>
  <div class="auth-links"><button class="btn quiet" data-act="signout">Sign out</button></div></div></div>`;
}
function viewDisabled() {
  return `<div class="login"><div class="card"><div class="login-logo">${orgMark(S.org, 48)}<h1>${esc(S.org ? S.org.name : "This company")} is turned off</h1></div>
  <p class="muted">Access to this company has been turned off. Your data hasn't been deleted.${CFG.supportEmail ? ` Contact <a href="mailto:${esc(CFG.supportEmail)}">${esc(CFG.supportEmail)}</a> for help.` : ""}</p>
  ${S.orgs.length > 1 ? `<button class="btn block" data-act="orgs">${icon("swap", 18)} Switch company</button>` : ""}
  <div class="auth-links"><button class="btn quiet" data-act="signout">Sign out</button></div></div></div>`;
}

/* ---------------------------------------------------------------- Platform admin */
async function loadAdmin() {
  try {
    const [orgs, users, pricing, pe, invites] = await Promise.all([S.be.adminOrgs(), S.be.adminUsers(), S.be.pricing().catch(() => null), S.be.platformEmail().catch(() => null), S.be.adminInvites().catch(() => [])]);
    S.admin = { orgs, users, invites }; S.pricing = pricing; S.platformEmail = pe;
  } catch (e) { toast(e.message); S.admin = { orgs: [], users: [] }; }
  render(true);
}
/** "5 min ago", "3 h ago", "yesterday", "4 days ago", or a date for anything older than a month. */
function ago(iso) {
  if (!iso) return "never";
  const m = (Date.now() - new Date(iso).getTime()) / 60000;
  if (m < 2) return "just now";
  if (m < 60) return `${Math.round(m)} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  const d = Math.floor(m / 1440);
  if (d === 1) return "yesterday";
  if (d < 30) return `${d} days ago`;
  return fmtIso(iso);
}
const lastActive = (u) => [u.last_seen_at, u.last_sign_in_at].filter(Boolean).sort().pop() || null;
const STATE = { trial: ["Trial", "acc"], active: ["Paying", "ok"], free: ["Free", ""], grace: ["Payment failed", "warn"], locked: ["Locked", "bad"], disabled: ["Turned off", "bad"] };
function stateChip(o) {
  const [l, c] = STATE[o.state] || [o.state, ""];
  const extra = o.state === "trial" && o.trial_ends_at ? ` · ${Math.max(0, daysUntil(o.trial_ends_at))}d` : o.state === "active" && o.plan_interval ? ` · ${o.plan_interval === "year" ? "yearly" : "monthly"}` : "";
  return `<span class="chip ${c}">${l}${extra}</span>`;
}
function orgMonthly(o, p) {
  if (!p || !o.stripe_customer_id || !["active", "grace"].includes(o.state) || o.comp) return 0;
  return o.plan_interval === "year" ? (Number(p.base_year) + Number(p.seat_year) * (o.seats || 0)) / 12 : Number(p.base_month) + Number(p.seat_month) * (o.seats || 0);
}
function viewAdmin() {
  const A = S.admin;
  const back = S.org ? backTo("settings", "Settings") : "";
  if (!A) return `${back}<div class="empty">Loading…</div>`;
  const m = S.route.match(/^admin\/org\/(.+)$/);
  if (m) return viewAdminOrg(m[1]);
  const sub = S.route.split("/")[1] || "orgs";
  const tabs = [["orgs", "Companies", "admin"], ["users", "Users", "admin/users"], ["billing", "Billing", "admin/billing"], ["settings", "Settings", "admin/settings"]];
  const attention = A.orgs.filter((o) => ["grace", "locked"].includes(o.state)).length;
  let h = `${back}<div class="page-h"><h1>Platform admin</h1><div class="muted">${A.orgs.length} companies · ${A.users.length} users${attention ? ` · <span class="bad-text">${attention} need attention</span>` : ""}</div></div>
  <div class="segmented four">${tabs.map(([k, l, href]) => `<a href="#${href}" aria-current="${sub === k}">${l}</a>`).join("")}</div>`;
  if (sub === "users") {
    const sort = S.adminUserSort || "active", q = (S.adminUserQ || "").toLowerCase();
    const idle = (u) => { const a = lastActive(u); return !a || Date.now() - new Date(a).getTime() > 30 * 86400000; };
    let list = A.users.filter((u) => !q || `${u.email} ${u.full_name} ${u.orgs.map((o) => o.name).join(" ")}`.toLowerCase().includes(q));
    if (sort === "idle") list = list.filter(idle);
    list = [...list].sort((a, b) => sort === "new" ? String(b.created_at).localeCompare(String(a.created_at)) : sort === "name" ? (a.full_name || a.email).localeCompare(b.full_name || b.email) : String(lastActive(b) || "").localeCompare(String(lastActive(a) || "")));
    const activeWeek = A.users.filter((u) => { const a = lastActive(u); return a && Date.now() - new Date(a).getTime() < 7 * 86400000; }).length;
    h += `<div class="tiles"><div class="tile"><div class="v">${A.users.length}</div><div class="l">Users</div></div><div class="tile"><div class="v">${activeWeek}</div><div class="l">Active in the last 7 days</div></div>
      <div class="tile"><div class="v">${A.users.filter((u) => Date.now() - new Date(u.created_at).getTime() < 30 * 86400000).length}</div><div class="l">Signed up in the last 30 days</div></div><div class="tile"><div class="v">${(A.invites || []).length}</div><div class="l">Invited, not joined yet</div></div></div>
    <div class="search">${icon("search", 20)}<input type="search" id="au-q" placeholder="Name, email or company" value="${esc(S.adminUserQ || "")}" aria-label="Search users"></div>
    <div class="chips">${[["active", "Recently active"], ["new", "Newest"], ["name", "Name"], ["idle", "Inactive 30+ days"]].map(([k, l]) => `<button data-act="admin-user-sort" data-v="${k}" aria-pressed="${sort === k}">${l}</button>`).join("")}</div>
    <div class="list">${list.map((u) => `<button class="item link" data-act="admin-user" data-uid="${u.id}"><span class="avatar">${esc(initials(u.full_name || u.email))}</span><div class="body"><div class="title">${esc(u.full_name || u.email)} ${u.is_admin ? '<span class="chip acc">Admin</span>' : ""}${u.suspended ? '<span class="chip bad">Suspended</span>' : ""}</div><div class="sub">${esc(u.email)}</div><div class="sub wrap">${u.orgs.length ? u.orgs.map((o) => `${esc(o.name)} (${esc(ROLE_NAME[o.role] || o.role)})`).join(", ") : "No company"}</div>
      <div class="sub">Active ${esc(ago(lastActive(u)))} · joined ${esc(fmtIso(u.created_at))}</div></div>${icon("chevron", 18)}</button>`).join("") || `<div class="empty">Nobody matches.</div>`}</div>
    ${(A.invites || []).length ? `<section class="section"><div class="section-h"><h2>Invited, not joined yet</h2></div><div class="list">${A.invites.map((i) => `<div class="item"><span class="avatar">${icon("mail", 18)}</span><div class="body"><div class="title">${esc(i.email)}</div><div class="sub">${esc(i.org_name)} · ${esc(ROLE_NAME[i.role] || i.role)}</div><div class="sub">Invited ${esc(ago(i.created_at))}${i.invited_by ? ` by ${esc(i.invited_by)}` : ""}</div></div></div>`).join("")}</div></section>` : ""}`;
  } else if (sub === "billing") {
    const p = S.pricing, mrr = A.orgs.reduce((s, o) => s + orgMonthly(o, p), 0);
    const soon = (d, n) => d && daysUntil(d) >= 0 && daysUntil(d) <= n;
    const groups = [
      ["Renewing in the next 30 days", A.orgs.filter((o) => o.state === "active" && !o.cancel_at_period_end && soon(o.current_period_end, 30)), (o) => `${o.plan_interval === "year" ? "Yearly" : "Monthly"} · ${fmtIso(o.current_period_end)} · ${cents(o.plan_interval === "year" ? orgMonthly(o, p) * 12 : orgMonthly(o, p), (p && p.currency || "cad").toUpperCase())}`],
      ["Trials ending in the next 14 days", A.orgs.filter((o) => o.state === "trial" && soon(o.trial_ends_at, 14)), (o) => `Ends ${fmtIso(o.trial_ends_at)}`],
      ["Payment failed", A.orgs.filter((o) => o.state === "grace"), (o) => `Since ${fmtIso(o.past_due_since)}`],
      ["Cancelling", A.orgs.filter((o) => o.cancel_at_period_end && o.state === "active"), (o) => `Ends ${fmtIso(o.current_period_end)}`],
      ["Locked", A.orgs.filter((o) => o.state === "locked"), (o) => (o.stripe_customer_id ? "Unpaid" : "Trial ended")],
    ];
    h += `<div class="tiles"><div class="tile"><div class="v">${cents(mrr, (p && p.currency || "cad").toUpperCase())}</div><div class="l">Monthly recurring revenue</div></div><div class="tile"><div class="v">${A.orgs.filter((o) => o.state === "active").length}</div><div class="l">Paying companies</div></div>
      <div class="tile"><div class="v">${A.orgs.filter((o) => o.state === "trial").length}</div><div class="l">On a free trial</div></div><div class="tile"><div class="v">${A.orgs.filter((o) => o.state === "free").length}</div><div class="l">Free accounts</div></div></div>`;
    for (const [title, list, sub2] of groups) if (list.length) h += `<section class="section"><div class="section-h"><h2>${title}</h2><span class="muted small">${list.length}</span></div><div class="list">${list.map((o) => `<a class="item link" href="#admin/org/${o.id}"><div class="body"><div class="title">${esc(o.name)}</div><div class="sub">${esc(sub2(o))}</div></div>${stateChip(o)}</a>`).join("")}</div></section>`;
    h += `<div class="small muted pad">You also get this as an email every morning when anything needs your attention.</div>`;
  } else if (sub === "settings") {
    const p = S.pricing || {}, d = (c) => (Number(c || 0) / 100).toFixed(2);
    h += `<form class="card" data-form="admin-pricing"><h3>Pricing</h3><div class="small muted">Changes apply to new subscriptions. Existing subscribers keep their current price.</div>
      <div class="grid2"><label class="field"><span>Monthly price</span><input type="number" step="0.01" min="0" name="base_month" id="ap-bm" value="${d(p.base_month)}"></label><label class="field"><span>Yearly price</span><input type="number" step="0.01" min="0" name="base_year" id="ap-by" value="${d(p.base_year)}"></label>
      <label class="field"><span>Extra user, monthly</span><input type="number" step="0.01" min="0" name="seat_month" id="ap-sm" value="${d(p.seat_month)}"></label><label class="field"><span>Extra user, yearly</span><input type="number" step="0.01" min="0" name="seat_year" id="ap-sy" value="${d(p.seat_year)}"></label>
      <label class="field"><span>Users included</span><input type="number" min="1" name="included_users" id="ap-iu" value="${esc(p.included_users ?? 3)}"></label><label class="field"><span>Free trial (days)</span><input type="number" min="0" name="trial_days" id="ap-td" value="${esc(p.trial_days ?? 30)}"></label>
      <label class="field"><span>Grace period after a failed payment (days)</span><input type="number" min="1" name="grace_days" id="ap-gd" value="${esc(p.grace_days ?? 14)}"></label></div>
      <div class="small muted">${S.status && S.status.billing === false ? "Online billing isn't connected yet: run <code>npm run setup</code> with your Stripe key." : "Stripe is connected. New prices are created in Stripe when you save."}</div>
      <button class="btn primary" type="submit">Save pricing</button></form>
    <form class="card" data-form="platform-email"><h3>Platform email</h3><div class="small muted">Sends billing warnings to companies and your daily summary to you. Use a Gmail address and an app password (see Settings → Reminders → Email in any company for how to make one).</div>
      <label class="field"><span>Gmail address</span><input type="email" name="address" id="pe-a" value="${esc(S.platformEmail || "")}" placeholder="informa.app@gmail.com"></label>
      <label class="field"><span>App password</span><input type="password" name="password" id="pe-p" placeholder="${S.platformEmail ? "Saved. Paste a new one to replace it" : "abcd efgh ijkl mnop"}"></label>
      <div class="row-btns"><button class="btn primary" type="submit">Save</button>${S.platformEmail ? `<button type="button" class="btn" data-act="admin-test-email">Send me a test</button>` : ""}</div></form>`;
  } else {
    const F = S.adminFilter || "all";
    const filters = [["all", "All"], ["trial", "Trial"], ["active", "Paying"], ["attention", "Needs attention"], ["free", "Free"], ["disabled", "Turned off"]];
    const list = A.orgs.filter((o) => F === "all" || (F === "attention" ? ["grace", "locked"].includes(o.state) : o.state === F));
    h += `<button class="btn primary block" data-act="admin-neworg">${icon("plus", 18)} Create a company</button>
    <div class="chips">${filters.map(([k, l]) => `<button data-act="admin-filter" data-f="${k}" aria-pressed="${F === k}">${l}</button>`).join("")}</div>
    <div class="list">${list.map((o) => `<a class="item link" href="#admin/org/${o.id}"><span class="org-initials" style="background:${esc(o.brand_color)};color:${readableOn(o.brand_color)}">${esc(initials(o.name))}</span><div class="body"><div class="title">${esc(o.name)} ${o.onboarded ? "" : '<span class="chip">Setup not finished</span>'}</div><div class="sub">${o.members} user${o.members == 1 ? "" : "s"}${o.pending_invites ? ` · ${o.pending_invites} invited` : ""} · ${o.customers} customers</div><div class="sub">Active ${esc(ago(o.last_active))}</div></div>${stateChip(o)}</a>`).join("") || `<div class="empty">No companies here.</div>`}</div>`;
  }
  return h;
}
function viewAdminOrg(id) {
  const o = S.admin.orgs.find((x) => x.id === id);
  if (!o) return `${backTo("admin", "Admin")}<div class="empty">Company not found.</div>`;
  const people = S.admin.users.flatMap((u) => u.orgs.filter((x) => x.org_id === id).map((x) => ({ ...u, role: x.role, here: x })));
  const invited = (S.admin.invites || []).filter((i) => i.org_id === id);
  const test = (S.status && S.status.stripeTest) !== false;
  const billingLine = o.comp ? "Free account (no charges)" : o.state === "trial" ? `Free trial until ${fmtIso(o.trial_ends_at)}` : o.state === "active" ? `${o.plan_interval === "year" ? "Yearly" : "Monthly"} · ${o.cancel_at_period_end ? "ends" : "renews"} ${fmtIso(o.current_period_end)}${o.seats ? ` · ${o.seats} extra user${o.seats > 1 ? "s" : ""}` : ""}` : o.state === "grace" ? `Payment failed ${fmtIso(o.past_due_since)}` : o.state === "locked" ? (o.stripe_customer_id ? "Locked: unpaid" : "Locked: trial ended") : o.state === "disabled" ? "Turned off" : "";
  return `${backTo("admin", "Admin")}<div class="page-h"><h1>${esc(o.name)}</h1><div class="muted">${o.customers} customers · created ${esc(fmtIso(o.created_at))} · active ${esc(ago(o.last_active))}</div></div>
  <section class="card"><div class="setting"><div class="body"><div class="row-btns"><strong>Billing</strong>${stateChip(o)}</div><div class="small muted">${esc(billingLine)}</div></div></div>
    <div class="row-btns">
      <button class="btn sm" data-act="admin-comp" data-org="${id}" data-v="${o.comp ? "" : "1"}">${o.comp ? "Charge normally" : "Make free"}</button>
      ${!o.comp && !o.stripe_customer_id || o.state === "trial" || (o.state === "locked" && !o.stripe_customer_id) ? `<button class="btn sm" data-act="admin-trial" data-org="${id}">Set trial end</button>` : ""}
      ${o.stripe_customer_id ? `<a class="btn sm" href="https://dashboard.stripe.com/${test ? "test/" : ""}customers/${esc(o.stripe_customer_id)}" target="_blank" rel="noopener">Open in Stripe</a>` : ""}
    </div></section>
  <section class="card"><div class="setting"><div class="body"><strong>${o.disabled ? "Turned off" : "Turned on"}</strong><div class="small muted">${o.disabled ? "Nobody at this company can open it. Their data is kept." : "Turning a company off blocks everyone's access right away, whatever their billing."}</div></div>
    <button class="btn sm ${o.disabled ? "primary" : "danger"}" data-act="admin-disable" data-org="${id}" data-v="${o.disabled ? "" : "1"}">${o.disabled ? "Turn on" : "Turn off"}</button></div></section>
  <div class="row-btns"><button class="btn primary" data-act="admin-addmember" data-org="${id}">${icon("plus", 18)} Link a user</button><button class="btn" data-act="admin-open" data-org="${id}">Open this company</button></div>
  <section class="section"><div class="section-h"><h2>Users</h2></div><div class="list">${people.map((u) => `<div class="item"><span class="avatar">${esc(initials(u.full_name || u.email))}</span><div class="body"><div class="title">${esc(u.full_name || u.email)}${u.suspended ? ' <span class="chip bad">Suspended</span>' : ""}</div><div class="sub">${esc(u.email)}</div><div class="sub wrap">Active here ${esc(ago(u.here.last_seen))} · joined ${esc(fmtIso(u.here.joined || u.created_at))}</div></div><div class="end"><span class="chip">${esc(ROLE_NAME[u.role] || u.role)}</span><button class="icon-btn plain" data-act="admin-unlink" data-org="${id}" data-uid="${u.id}" data-email="${esc(u.email)}" aria-label="Remove">${icon("x", 18)}</button></div></div>`).join("") || `<div class="empty small">Nobody linked yet.</div>`}
    ${invited.map((i) => `<div class="item"><span class="avatar">${icon("mail", 18)}</span><div class="body"><div class="title">${esc(i.email)} <span class="chip">Invited</span></div><div class="sub">${esc(ROLE_NAME[i.role] || i.role)} · invited ${esc(ago(i.created_at))}</div></div></div>`).join("")}</div></section>
  <button class="btn block danger" data-act="admin-delorg" data-org="${id}" data-name="${esc(o.name)}">Delete company</button>`;
}

/* ---------------------------------------------------------------- Tour + getting started */
/* ---------------------------------------------------------------- Install to home screen
   Chrome, Edge and Samsung Internet offer a real install prompt (beforeinstallprompt). iPhone/iPad and
   Firefox don't, so for those we show the steps. */
let installEvt = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; if (S.screen === "app") render(true); });
addEventListener("appinstalled", () => { installEvt = null; LS.set("inf_installed", 1); toast(`${PLATFORM} is installed. Open it from your home screen.`); if (S.screen === "app") render(true); });
const isAndroid = () => /Android/i.test(navigator.userAgent);
const isPhone = () => isIOS() || isAndroid();
function installKind() {
  if (isStandalone()) return "installed";
  if (installEvt) return "prompt";
  const ua = navigator.userAgent;
  if (isIOS()) return /CriOS|FxiOS|EdgiOS/.test(ua) ? "ios-other" : "ios";
  if (isAndroid()) return /Firefox/.test(ua) ? "android-firefox" : "android";
  if (/Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)) return "mac-safari";
  if (/Firefox/.test(ua)) return "firefox";
  return "desktop";
}
const installSub = () => ({ installed: "Installed on this device", prompt: "Add it to your home screen in one tap" }[installKind()] || "Opens like an app and works offline");
async function installNow() {
  if (!installEvt) { openSheet({ type: "install" }); return false; }
  const e = installEvt; installEvt = null;
  e.prompt();
  const { outcome } = await e.userChoice.catch(() => ({ outcome: "dismissed" }));
  if (outcome !== "accepted") { installEvt = e; toast("No problem. You can install it anytime from Settings."); return false; }
  return true;
}
/** The steps for this device, with small pictures of the buttons to look for. */
function installSteps() {
  const k = installKind(), share = `<span class="key">${icon("share", 16)}</span>`;
  const steps = {
    installed: [`You're already using the installed app. Nothing to do.`],
    prompt: [`Tap <strong>Install</strong> below, then confirm.`, `${esc(PLATFORM)} appears on your home screen (or in your apps on a computer).`],
    ios: [`Tap the <strong>Share</strong> button ${share} at the bottom of Safari (at the top on iPad).`, `Scroll down and tap <strong>Add to Home Screen</strong> <span class="key">${icon("plus", 16)}</span>.`, `Tap <strong>Add</strong>. Then open ${esc(PLATFORM)} from your home screen, not from Safari.`],
    "ios-other": [`Tap the <strong>Share</strong> button ${share} next to the address bar.`, `Tap <strong>Add to Home Screen</strong>. (If you don't see it, open this page in Safari and do it there.)`, `Open ${esc(PLATFORM)} from your home screen.`],
    android: [`Tap the <strong>⋮</strong> menu at the top right of the browser.`, `Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.`, `Tap <strong>Install</strong>, then open ${esc(PLATFORM)} from your home screen.`],
    "android-firefox": [`Tap the <strong>⋮</strong> menu.`, `Tap <strong>Install</strong> (or <strong>Add to Home screen</strong>).`, `Open ${esc(PLATFORM)} from your home screen.`],
    "mac-safari": [`In the menu bar, choose <strong>File → Add to Dock</strong>.`, `Open ${esc(PLATFORM)} from your Dock.`],
    firefox: [`Firefox on computers can't install apps. Bookmark this page, or open it in Chrome or Edge to install it.`],
    desktop: [`Click the install icon <span class="key">${icon("download", 16)}</span> at the right end of the address bar, or open the browser menu and choose <strong>Install ${esc(PLATFORM)}</strong>.`, `Open ${esc(PLATFORM)} from your apps or taskbar.`],
  };
  return steps[k] || steps.desktop;
}
const installStepsHtml = () => `<ol class="install-steps">${installSteps().map((t) => `<li>${t}</li>`).join("")}</ol>`;

/* Guided tour: each step opens a screen, highlights a real part of it and points to it.
   Steps can be limited by role or data (when), skipped if their target isn't on screen (optional),
   and offer a shortcut button (cta) that ends the tour and opens that setting. */
const firstCust = () => S.customers[0];
const custRoute = () => (firstCust() ? "c/" + firstCust().id : null);
const gmailOn = () => !!(S.integ && S.integ.gmail);
const TOUR = [
  { ch: "Welcome", route: "today", t: () => `Welcome to ${esc(PLATFORM)}`, d: () => `Here's a two-minute walk around the app. Tap Next to move along, or close it anytime: you can replay it from Settings.` },
  { ch: "Today", route: "today", sel: '.tabbar a[href="#today"]', t: () => "Today is your to-do list", d: () => "Start here each morning. Follow-ups that are due, tune-ups coming up and visits booked for today all land here. The red number shows how many need you." },
  { ch: "Today", route: "today", sel: '[data-tour="needs"]', optional: true, t: () => "Things that need you", d: () => "Tap a row to open that customer. Tap ✓ when it's done and it drops off the list. Overdue items are marked in red." },
  { ch: "Today", route: "today", sel: ".gs", optional: true, t: () => "Your getting-started list", d: () => "Work through these to get set up. Each takes a minute, and they tick themselves off as you go." },
  { ch: "Today", route: "today", sel: ".fab", optional: true, when: () => canEdit(), t: () => "Add a customer", d: () => "Name, phone, email and address. Then add their furnace, AC and other equipment so you know what you're walking into." },
  { ch: "Customers", route: "customers", when: () => !S.customers.length, t: () => "Each customer gets their own page", d: () => `Once you add someone, their page has <strong>Call</strong>, <strong>Text</strong>, <strong>Email</strong> and <strong>Directions</strong> buttons, their next tune-up, equipment, to-dos and full service history. Call and Text use your phone. ${gmailOn() ? "Email sends straight from the app." : "Email opens your phone's email app until your company connects an email account in Settings → Reminders."}` },
  { ch: "Customer page", route: custRoute, sel: ".contact", when: () => S.customers.length, t: () => "Call, text, email or get directions", d: () => `<strong>Call</strong> dials from your phone. <strong>Text</strong> opens your phone's messages with a ready-made message to edit. <strong>Directions</strong> opens maps. ${gmailOn() ? `<strong>Email</strong> sends straight from ${esc(PLATFORM)} using ${esc(S.integ.gmail)}, after you confirm.` : `<strong>Email</strong> opens your phone's email app for now. Once your company connects an email account (Settings → Reminders), it sends straight from ${esc(PLATFORM)} instead.`}` },
  { ch: "Customer page", route: custRoute, sel: ".next-card", optional: true, when: () => S.customers.length, t: () => "Their next tune-up", d: () => "Worked out from their plan or last tune-up. Tap the date to change it, or Book to put a visit on the calendar." },
  { ch: "Customer page", route: custRoute, sel: '.next-card [data-act="visit"]', optional: true, when: () => S.customers.length && canEdit(), t: () => "Log every job", d: () => "After a visit, log it here with notes and the amount. The next tune-up date, review request and check-in are set up for you." },
  { ch: "Customer page", route: custRoute, sel: '.switch:has([data-act="auto-toggle"])', optional: true, when: () => S.customers.length, t: () => "Automatic reminders", d: () => "Switch this on for customers who've said yes, and tune-up reminders, review requests and check-ins go out by email or text on their own. Canadian anti-spam law requires their OK, so we record the date." },
  { ch: "Customer page", route: custRoute, sel: '[data-tour="todo"]', optional: true, when: () => S.customers.length, t: () => "To-dos for this customer", d: () => "Call-backs, quotes to send, parts to order. Each gets a due date and shows on Today when it's time." },
  { ch: "Customer page", route: custRoute, sel: '[data-tour="equipment"]', optional: true, when: () => S.customers.length, t: () => "Their equipment", d: () => "Model, serial, install year, filter size, warranty and notes. Older systems show up as replacement leads in Insights." },
  { ch: "Customers", route: "customers", sel: '.tabbar a[href="#customers"]', t: () => "All your customers", d: () => "Search by name, phone, address or serial number, and filter to who's due, on a plan or getting automatic reminders." },
  { ch: "Customers", route: "customers", sel: 'a[href="#campaigns"]', when: () => canAdmin(), t: () => "Email many customers at once", d: () => "Send a fall tune-up reminder, a promotion or your holiday hours to a group: everyone due, plan members, older systems, or people you pick. Each email is personal, and the unsubscribe link and your business details are added for you." },
  { ch: "Calendar", route: "calendar", sel: '[data-act="cal-sync"]', fallback: '.tabbar a[href="#calendar"]', t: () => "Your calendar, on your phone", d: () => "Booked visits, tune-ups and follow-ups in one place. Sync to phone adds them to your phone's own calendar and keeps them up to date." },
  { ch: "Calendar", route: "calendar", sel: ".fab", optional: true, when: () => canEdit() && S.customers.length, t: () => "Book a visit", d: () => "Pick the customer, the day and the time. It shows on Today that morning and in your morning summary." },
  { ch: "Insights", route: "insights", sel: '.tabbar a[href="#insights"]', t: () => "See what it's worth", d: () => "Revenue, plan members, how many reminders went out for you and the tune-ups they brought in, plus replacement work waiting in your customer list." },
  { ch: "Settings", route: "settings", sel: 'a[href="#settings/reminders"]', t: () => "Reminders & notifications", d: () => "This is where notifications and automatic messages are set up. Let's look inside." },
  { ch: "Reminders", route: "settings/reminders", sel: '.setting:has([data-act="push-toggle"])', optional: true, t: () => "Your morning summary", d: () => (isIOS() && !isStandalone() ? "Add the app to your home screen first (we'll show you how at the end), then switch this on for a notification each morning with what's on today." : "Switch this on to get a notification each morning with what's on today. Each person turns it on for their own phone.") },
  { ch: "Reminders", route: "settings/reminders", sel: '[data-act="gmail-setup"]', optional: true, when: () => canAdmin(), cta: () => (gmailOn() ? null : { label: "Connect email now", act: "gmail-setup" }),
    t: () => (gmailOn() ? "Email is connected" : "Important: connect an email"), d: () => (gmailOn() ? `Automatic emails and the Email button send from ${esc(S.integ.gmail)}.` : `<strong>Automatic email reminders won't send until you connect an email account here.</strong> Use a Gmail address and an app password, it takes about 3 minutes. Until then, the Email button on a customer opens your phone's email app.`) },
  { ch: "Reminders", route: "settings/reminders", sel: '[data-act="sms-setup"]', optional: true, when: () => canAdmin(), cta: () => (S.integ && S.integ.sms ? null : { label: "Set up texting", act: "sms-setup" }),
    t: () => "Automatic texts", d: () => (S.integ && S.integ.sms ? "Automatic texts are sent from your connected Android phone." : "To send automatic texts, connect a spare Android phone with the free textbee app. Without it, reminders go by email only, and the Text button uses your own phone.") },
  { ch: "Reminders", route: "settings/reminders", sel: '[data-tour="kinds"]', optional: true, when: () => canAdmin(), t: () => "Choose what goes out", d: () => "Pick which messages are sent automatically and how many days before a tune-up the reminder goes out. Only customers with Automatic reminders on get them." },
  { ch: "Reminders", route: "settings/reminders", when: () => !canAdmin(), t: () => "Automatic messages", d: () => "Your company admin connects the email and texting accounts that automatic reminders are sent from. Until they do, the Email button opens your phone's email app." },
  { ch: "Settings", route: "settings", sel: 'a[href="#settings/team"]', when: () => canAdmin(), t: () => "Bring in your team", d: () => "Invite technicians and office staff. Admins can change everything, technicians can edit customers, and view-only people can just look." },
  { ch: "Settings", route: "settings", sel: 'a[href="#settings/quickbooks"]', when: () => canAdmin(), cta: () => (S.qb ? null : { label: "Connect QuickBooks", act: "qb" }),
    t: () => "Use QuickBooks Online?", d: () => (S.qb ? `You're connected to ${esc(S.qb.company_name || "QuickBooks")}. New and changed customers and invoices come in automatically, and anything deleted in QuickBooks waits here for your OK.` : `Connect it and your customers and invoices come in automatically, and stay in sync. ${esc(PLATFORM)} only reads from QuickBooks, never changes your books, and never deletes anything without asking.`) },
  { ch: "Settings", route: "settings", sel: 'a[href="#settings/data"]', when: () => canAdmin(), t: () => "Import or export", d: () => "Bring in customers and past invoices from a QuickBooks export (Online or Desktop) or any spreadsheet. Import the same sheet again later and it shows what changed and only adds what's new. You can also download everything here." },
  { ch: "Settings", route: "settings", sel: 'a[href="#settings/plans"]', when: () => canAdmin(), t: () => "Maintenance plans", d: () => "Set up your plans with a price and how often tune-ups happen. Signing a customer up sets their tune-up dates automatically." },
  { ch: "Install", skip: "Skip install", route: "settings", sel: '[data-act="install"]', when: () => !isStandalone(), t: () => (isPhone() ? "Install it on your phone" : "Install the app"), d: () => `${esc(PLATFORM)} works best installed: it opens from your home screen like any app, works with no signal, updates itself${isIOS() ? ", and on iPhone it's the only way to get the morning summary" : ""}. You can always do this later from here.` },
  { ch: "Install", skip: "Skip install", route: "settings", when: () => !isStandalone(), cta: () => (installEvt ? { label: `Install ${PLATFORM} now`, act: "install-now", primary: true } : null), t: () => (installEvt ? "Install in one tap" : isIOS() ? "Add it to your home screen" : "How to install"), d: () => installStepsHtml() },
  { ch: "All set", route: "settings", sel: '[data-act="tour"]', t: () => "You're all set", d: () => "Replay this tour anytime from here. Install, terms, privacy and support are in this section too." },
];
const tourRoute = (st) => (typeof st.route === "function" ? st.route() : st.route);
function maybeStartTour() { if (S.me && !DEMO && !LS.get("inf_tour_" + S.me.id) && S.screen === "app") startTour(); }
function startTour() { S.tour = { i: 0, dir: 1, steps: TOUR.filter((st) => !st.when || st.when()) }; tourShow(); }
function endTour(stay) { if (S.me) LS.set("inf_tour_" + S.me.id, 1); S.tour = null; const r = S.route; render(true); if (!stay && r !== "today") go("today"); }
const tourSteps = () => (S.tour && S.tour.steps) || TOUR;
/** Moves to step i (skipping steps that can't be shown), opening its screen. */
function tourStep(i, dir = 1) {
  const steps = tourSteps();
  while (steps[i] && steps[i].route && !tourRoute(steps[i])) i += dir;   // e.g. customer steps with no customers yet
  if (i < 0) i = 0;
  if (i >= steps.length) return endTour();
  S.tour = { ...S.tour, i, dir }; tourShow();
}
function tourShow() {
  const r = tourRoute(tourSteps()[S.tour.i]);
  closeSheet();
  if (r && r !== S.route) go(r); else render(true);
}
function viewTour() {
  const steps = tourSteps(), i = S.tour.i, st = steps[i], last = i === steps.length - 1, n = steps.length, cta = st.cta && st.cta();
  return `<div class="coach" role="dialog" aria-modal="true" aria-labelledby="coach-t"><div class="coach-spot"></div>
    <div class="coach-bubble"><i class="coach-arrow"></i>
      <div class="coach-top"><span class="small muted">${st.ch ? `<strong class="coach-ch">${esc(st.ch)}</strong> · ` : ""}${i + 1} of ${n}</span><button class="icon-btn plain" data-act="tour-done" aria-label="Close tour">${icon("x", 18)}</button></div>
      <h3 id="coach-t">${st.t()}</h3><p>${st.d()}</p>
      ${cta ? `<button class="btn sm block coach-cta ${cta.primary ? "primary" : ""}" data-act="${cta.act === "install-now" ? "install-now" : "tour-cta"}" data-cta="${cta.act}">${cta.act === "install-now" ? icon("download", 16) + " " : ""}${esc(cta.label)}</button>` : ""}
      <div class="coach-bar"><i style="width:${((i + 1) / n) * 100}%"></i></div>
      <div class="coach-actions">${i ? `<button class="btn sm" data-act="tour-back">Back</button>` : `<button class="btn sm quiet" data-act="tour-done">Skip tour</button>`}${st.skip && !last ? `<button class="btn sm quiet" data-act="tour-skip">${esc(st.skip)}</button>` : ""}<button class="btn sm primary" data-act="${last ? "tour-done" : "tour-next"}">${last ? "Done" : "Next"}</button></div>
    </div></div>`;
}
/** Runs after each render: finds the highlighted element, scrolls to it, and places the spotlight and bubble. */
function placeTour(scroll) {
  const coach = $(".coach"); if (!coach || !S.tour) return;
  const st = tourSteps()[S.tour.i];
  const visible = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  let el = st.sel ? [...document.querySelectorAll(st.sel)].find(visible) : null;
  if (!el && st.fallback) el = [...document.querySelectorAll(st.fallback)].find(visible);
  if (st.sel && !el && st.optional) return tourStep(S.tour.i + S.tour.dir, S.tour.dir);
  const spot = $(".coach-spot", coach), bub = $(".coach-bubble", coach), arrow = $(".coach-arrow", coach);
  const vw = innerWidth, vh = innerHeight, gap = 14, pad = 6;
  bub.style.width = Math.min(340, vw - 24) + "px";
  if (!el) {
    spot.style.cssText = "left:50%;top:50%;width:0;height:0";
    coach.classList.add("center");
    bub.style.left = (vw - bub.offsetWidth) / 2 + "px"; bub.style.top = Math.max(12, (vh - bub.offsetHeight) / 2) + "px";
    arrow.style.display = "none"; coach.classList.add("ready"); return;
  }
  coach.classList.remove("center");
  if (scroll) {
    const r0 = el.getBoundingClientRect(), fixed = getComputedStyle(el).position === "fixed" || el.closest(".tabbar");
    if (!fixed && (r0.top < 70 || r0.bottom > vh - 260)) { window.scrollBy(0, r0.top - Math.min(140, vh * 0.25)); }
  }
  const r = el.getBoundingClientRect();
  spot.style.cssText = `left:${r.left - pad}px;top:${r.top - pad}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px`;
  const bh = bub.offsetHeight, bw = bub.offsetWidth;
  const below = r.bottom + pad + gap + bh < vh - 8 || r.top - pad - gap - bh < 8 && r.bottom < vh / 2;
  const top = below ? r.bottom + pad + gap : r.top - pad - gap - bh;
  const cx = r.left + r.width / 2, left = Math.min(Math.max(12, cx - bw / 2), vw - bw - 12);
  bub.style.left = left + "px"; bub.style.top = Math.max(8, top) + "px";
  arrow.style.display = ""; arrow.className = "coach-arrow " + (below ? "up" : "down");
  arrow.style.left = Math.min(Math.max(18, cx - left), bw - 18) + "px";
  coach.classList.add("ready");
}
addEventListener("resize", () => placeTour(false));
addEventListener("scroll", () => placeTour(false), { passive: true });
addEventListener("keydown", (e) => {
  if (!S.tour) return;
  if (e.key === "Escape") endTour();
  else if (e.key === "ArrowRight") tourStep(S.tour.i + 1, 1);
  else if (e.key === "ArrowLeft" && S.tour.i) tourStep(S.tour.i - 1, -1);
});
function gettingStarted() {
  if (!S.org || LS.get("inf_gs_hidden_" + S.org.id)) return "";
  const any = (f) => S.customers.some(f);
  const items = [
    ["Add or import your customers", S.customers.length > 0, canAdmin() ? "" : "newcust", canAdmin() ? "#settings/import" : ""],
    ["Add a piece of equipment", any((c) => (c.equipment || []).length), S.customers[0] ? `open:${S.customers[0].id}` : "newcust", ""],
    ["Log a job", any((c) => (c.visits || []).length), S.customers[0] ? `open:${S.customers[0].id}` : "newcust", ""],
    ["Book a visit", any((c) => (c.appointments || []).length), "", "#calendar"],
    ["Turn on your morning summary", S.pushOn, "", "#settings/reminders"],
  ];
  if (canAdmin()) items.push(["Add your team", (S.bill && S.bill.members > 1), "", "#settings/team"], ["Connect email or texting", !!(S.integ && (S.integ.gmail || S.integ.sms)), "", "#settings/reminders"]);
  const done = items.filter((x) => x[1]).length;
  if (done === items.length) return "";
  return `<section class="card gs"><div class="setting"><div class="body"><strong>Getting started</strong><div class="small muted">${done} of ${items.length} done</div></div><button class="btn sm quiet" data-act="gs-hide">Hide</button></div>
    <div class="progress"><i style="width:${(done / items.length) * 100}%"></i></div>
    <div class="gs-list">${items.map(([label, ok, act, href]) => {
      const inner = `<span class="gs-check ${ok ? "ok" : ""}">${ok ? icon("check", 14) : ""}</span><span class="${ok ? "done-text" : ""}">${label}</span>`;
      if (ok) return `<div class="gs-item">${inner}</div>`;
      if (href) return `<a class="gs-item link" href="${href}">${inner}${icon("chevron", 16)}</a>`;
      const [a2, id] = act.split(":");
      return `<button class="gs-item link" data-act="${a2}" ${id ? `data-id="${id}"` : ""}>${inner}${icon("chevron", 16)}</button>`;
    }).join("")}</div></section>`;
}

/* ---------------------------------------------------------------- Insights */
function lastMonths(n) { const out = [], d = new Date(); d.setDate(1); for (let i = n - 1; i >= 0; i--) { const x = new Date(d.getFullYear(), d.getMonth() - i, 1); out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`); } return out; }
function barChart(labels, values, fmtV, label) {
  const W = 640, H = 200, pad = { l: 8, r: 8, t: 34, b: 30 }, max = Math.max(1, ...values), n = values.length, bw = (W - pad.l - pad.r) / n;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
    <line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}" class="axis"/>
    <line x1="${pad.l}" x2="${W - pad.r}" y1="${y(max)}" y2="${y(max)}" class="grid"/><text x="${W - pad.r}" y="${y(max) - 6}" text-anchor="end" class="tick">${esc(fmtV(max))}</text>
    ${values.map((v, i) => `<g><title>${esc(labels[i])}: ${esc(fmtV(v))}</title><rect x="${pad.l + i * bw + bw * 0.18}" y="${y(v)}" width="${bw * 0.64}" height="${Math.max(0, y(0) - y(v))}" rx="4" class="${i === n - 1 ? "bar now" : "bar"}"/></g>`).join("")}
    ${labels.map((l, i) => ((n - 1 - i) % 3 === 0 ? `<text x="${pad.l + i * bw + bw / 2}" y="${H - 8}" text-anchor="middle" class="tick">${esc(l)}</text>` : "")).join("")}
  </svg>`;
}
function insightsData() {
  const t = today(), yr = addDays(t, -365), m30 = addDays(t, -30), months = lastMonths(12);
  const rev = Object.fromEntries(months.map((m) => [m, 0])), jobs = Object.fromEntries(months.map((m) => [m, 0]));
  let autoMsgs = 0, auto30 = 0, booked = 0, bookedRev = 0, fuDone30 = 0;
  for (const c of S.customers) {
    for (const v of c.visits || []) { const k = (v.date || "").slice(0, 7); if (k in rev) { rev[k] += Number(v.amount) || 0; jobs[k]++; } }
    for (const x of c.contacts || []) { if (x.auto && x.date >= yr) autoMsgs++; if (x.auto && x.date >= m30) auto30++; }
    for (const f of c.followups || []) if (f.done && f.doneAt >= m30) fuDone30++;
    // Tune-ups logged within 45 days after a tune-up reminder went out.
    const reminders = (c.contacts || []).filter((x) => x.tpl === "maint" && x.date >= yr).map((x) => x.date);
    for (const v of c.visits || []) if (v.type === "Maintenance" && reminders.some((d) => v.date >= d && diff(d, v.date) <= 45)) { booked++; bookedRev += Number(v.amount) || 0; }
  }
  const recent = S.customers.filter((c) => (c.visits || []).some((v) => v.date >= yr));
  const repeat = recent.filter((c) => (c.visits || []).length > 1).length;
  const visitsYr = S.customers.flatMap((c) => (c.visits || []).filter((v) => v.date >= yr));
  const billed = visitsYr.reduce((a, v) => a + (Number(v.amount) || 0), 0);
  const members = S.customers.filter((c) => c.plan && c.plan.active);
  const growth = months.map((m) => members.filter((c) => (c.plan.startDate || "").slice(0, 7) <= m).length);
  return { months, rev: months.map((m) => rev[m]), jobs: months.map((m) => jobs[m]), autoMsgs, auto30, booked, bookedRev, fuDone30, repeat, recentCount: recent.length, billed, jobsYr: visitsYr.length, members, growth };
}
function viewInsights() {
  const tabNow = S.insTab || "overview";
  const head = `<div class="page-h"><h1>Insights</h1><div class="muted">How ${esc(S.org.name)} is doing, and work you can win</div></div>
    <div class="segmented"><a href="#" data-act="ins-tab" data-v="overview" aria-current="${tabNow === "overview"}">Overview</a><a href="#" data-act="ins-tab" data-v="leads" aria-current="${tabNow === "leads"}">Leads</a></div>`;
  if (tabNow === "leads") return head + viewLeads(true);
  if (!S.customers.length) return head + `<div class="list"><div class="empty">Add customers and log a few jobs, and your numbers show up here.</div></div>`;
  const s = settings(), c$ = s.currency, D = insightsData(), t0 = today();
  const minutesSaved = D.autoMsgs * 4 + D.booked * 5;
  const monthLabel = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: "short" });
  const recurring = D.members.reduce((a, c) => a + (Number(c.plan.price) || 0), 0);
  const L = leads();
  const consented = S.customers.filter((c) => c.autoNotify && c.autoNotify.on).length;
  const dueSoon = S.customers.filter((c) => { const d = maintDue(c); return d && diff(t0, d.date) <= 30; }).length;
  const hero = D.autoMsgs || D.booked
    ? `<section class="card highlight"><div class="small">${esc(PLATFORM)} worked for you this year</div>
    <div class="hl-grid"><div><div class="big-date num">${D.autoMsgs}</div><div class="small">reminder${D.autoMsgs === 1 ? "" : "s"} sent automatically</div></div>
    <div><div class="big-date num">${D.booked}</div><div class="small">tune-up${D.booked === 1 ? "" : "s"} booked after a reminder${D.bookedRev ? ` (${money(D.bookedRev, c$)})` : ""}</div></div>
    <div><div class="big-date num">≈ ${minutesSaved >= 60 ? Math.round(minutesSaved / 6) / 10 + " h" : minutesSaved + " min"}</div><div class="small">of office time saved</div></div></div>
    <div class="small" style="opacity:.85">In the last 30 days: ${D.auto30} reminder${D.auto30 === 1 ? "" : "s"} sent for you, ${D.fuDone30} follow-up${D.fuDone30 === 1 ? "" : "s"} done.</div></section>`
    : `<section class="card highlight"><div class="small">Let ${esc(PLATFORM)} do the chasing</div>
    <div class="big-date num">${dueSoon}</div><div class="small">customer${dueSoon === 1 ? " is" : "s are"} due for a tune-up in the next 30 days. Only ${consented} ha${consented === 1 ? "s" : "ve"} automatic reminders on.</div>
    <div class="small" style="opacity:.85">Turn on Automatic reminders on a customer's page, and tune-up reminders, review requests and check-ins go out for you. Tune-ups booked from them are counted here.</div></section>`;
  return head + `
  ${hero}
  <div class="tiles">
    <div class="tile"><div class="v">${money(D.billed, c$)}</div><div class="l">Billed, last 12 months</div></div>
    <div class="tile"><div class="v">${D.jobsYr}</div><div class="l">Jobs, last 12 months</div></div>
    <div class="tile"><div class="v">${money(recurring, c$)}</div><div class="l">Maintenance plan income / yr</div></div>
    <div class="tile"><div class="v">${D.recentCount ? Math.round((D.repeat / D.recentCount) * 100) : 0}%</div><div class="l">Customers who came back</div></div>
  </div>
  <section class="card"><div class="setting"><div class="body"><h3>Revenue by month</h3><div class="small muted">${money(D.rev[D.rev.length - 1], c$)} so far this month · ${D.jobs[D.jobs.length - 1]} job${D.jobs[D.jobs.length - 1] === 1 ? "" : "s"}</div></div></div>
    ${barChart(D.months.map(monthLabel), D.rev, (v) => money(v, c$), "Revenue by month, last 12 months")}</section>
  <section class="card"><div class="setting"><div class="body"><h3>Maintenance plan members</h3><div class="small muted">${D.members.length} now${D.growth[0] < D.members.length ? `, up from ${D.growth[0]} a year ago` : ""}</div></div></div>
    ${barChart(D.months.map(monthLabel), D.growth, (v) => String(v), "Plan members by month")}</section>
  ${L.replace.length ? `<a class="card link-card" href="#" data-act="ins-tab" data-v="leads"><div class="setting"><div class="body"><h3>Replacement work waiting</h3><div class="small muted">${L.replace.length} system${L.replace.length > 1 ? "s" : ""} at replacement age or on R-22, worth about ${money(L.replace.length * (Number(s.avgReplacement) || 0), c$)}</div></div>${icon("chevron", 18)}</div></a>` : ""}`;
}


/* ================================================================ sheets (forms that slide up) */
function openSheet(s) { S.sheet = s; renderSheet(); setTimeout(() => { const el = document.querySelector(".sheet input:not([type=checkbox]):not([type=file]), .sheet select, .sheet textarea"); if (el && !s.noFocus && window.innerWidth > 640) el.focus(); }, 40); }
function closeSheet() { S.sheet = null; renderSheet(); }
function renderSheet() {
  const root = $("#sheetRoot"), m = S.sheet;
  if (!m) { root.innerHTML = ""; document.body.classList.remove("locked"); return; }
  document.body.classList.add("locked");
  let title = "", body = "";
  const c = m.cid ? byId(m.cid) : null;
  const actions = (primary, extra = "") => `<div class="sheet-actions">${extra}<button class="btn" type="button" data-act="close">Cancel</button><button class="btn primary" type="submit">${primary}</button></div>`;

  if (m.type === "cust") {
    const x = m.c || {}; title = m.c ? "Edit customer" : "New customer";
    body = `<form class="stack" data-form="cust">
      <label class="field"><span>Name</span><input type="text" name="name" id="c-name" required value="${esc(x.name)}" autocomplete="off"></label>
      <div class="grid2"><label class="field"><span>Phone</span><input type="tel" name="phone" id="c-phone" value="${esc(x.phone)}"></label><label class="field"><span>Email</span><input type="email" name="email" id="c-email" value="${esc(x.email)}"></label></div>
      <label class="field"><span>Address</span><input type="text" name="address" id="c-addr" value="${esc(x.address)}" autocomplete="off"></label>
      <label class="field"><span>How did they find you?</span><select name="source" id="c-src"><option value="">Choose…</option>${SOURCES.map((s) => `<option ${x.source === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
      <label class="field"><span>Getting in</span><input type="text" name="access" id="c-access" value="${esc(x.access)}" placeholder="Side door, dog, lockbox code…"></label>
      <label class="field"><span>Notes</span><textarea name="notes" id="c-notes">${esc(x.notes)}</textarea></label>
      ${m.c ? `<button type="button" class="btn danger" data-act="delcust" data-id="${x.id}">Delete customer</button>` : ""}
      ${actions(m.c ? "Save" : "Add customer")}</form>`;
  } else if (m.type === "eq") {
    const e = m.e || {}; title = m.e ? "Equipment" : "Add equipment";
    body = `<form class="stack" data-form="eq">
      <label class="field"><span>Type</span><select name="type" id="e-type">${EQUIP_TYPES.map((s) => `<option ${e.type === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
      <div class="grid2"><label class="field"><span>Brand</span><input type="text" name="brand" id="e-brand" value="${esc(e.brand)}"></label><label class="field"><span>Year installed</span><input type="number" name="installYear" id="e-year" min="1950" max="${thisYear()}" value="${esc(e.installYear)}" inputmode="numeric"></label>
      <label class="field"><span>Model</span><input type="text" name="model" id="e-model" value="${esc(e.model)}"></label><label class="field"><span>Serial</span><input type="text" name="serial" id="e-serial" value="${esc(e.serial)}"></label>
      <label class="field"><span>Filter size</span><input type="text" name="filterSize" id="e-filter" value="${esc(e.filterSize)}" placeholder="16x25x1"></label><label class="field"><span>Refrigerant</span><select name="refrigerant" id="e-ref">${["", "R-410A", "R-454B", "R-32", "R-22", "Other"].map((s) => `<option value="${s}" ${e.refrigerant === s ? "selected" : ""}>${s || "Not applicable"}</option>`).join("")}</select></label>
      <label class="field"><span>Warranty ends</span><input type="date" name="warrantyEnd" id="e-war" value="${esc(e.warrantyEnd)}"></label><label class="field"><span>Where</span><input type="text" name="location" id="e-loc" value="${esc(e.location)}" placeholder="Basement"></label></div>
      <label class="field"><span>Notes</span><textarea name="notes" id="e-notes" placeholder="Parts on hand, known issues, access to the unit…">${esc(e.notes)}</textarea></label>
      ${m.e ? `<button type="button" class="btn danger" data-act="deleq">Remove equipment</button>` : ""}
      ${actions("Save")}</form>`;
  } else if (m.type === "visit") {
    const v = m.v || (m.appt ? { date: m.appt.date <= today() ? m.appt.date : today(), type: m.appt.type, notes: m.appt.note || "" } : {}); const ty = v.type || m.vtype || "Maintenance"; title = m.v ? "Job" : "Log a job";
    const plan = c && c.plan && c.plan.active;
    body = `<form class="stack" data-form="visit"><div class="sub muted">${esc(c ? c.name : "")}</div>
      <div class="seg" role="radiogroup" aria-label="Job type">${VISIT_TYPES.map((t) => `<label><input type="radio" name="type" value="${t}" ${ty === t ? "checked" : ""}><span>${t === "Maintenance" ? "Tune-up" : t}</span></label>`).join("")}</div>
      <div class="grid2"><label class="field"><span>Date</span><input type="date" name="date" id="v-date" required value="${esc(v.date || today())}"></label><label class="field"><span>Amount</span><input type="number" name="amount" id="v-amt" min="0" step="0.01" inputmode="decimal" value="${esc(v.amount || "")}"></label></div>
      <label class="field"><span>What you did</span><textarea name="summary" id="v-sum" placeholder="Cleaned burners, replaced flame sensor, CO 0 ppm">${esc(v.summary)}</textarea></label>
      <label class="field"><span>Notes <span class="muted">(for your team)</span></span><textarea name="notes" id="v-notes" style="min-height:80px" placeholder="Parts to order, things to check next time…">${esc(v.notes)}</textarea></label>
      ${m.v ? `<button type="button" class="btn danger" data-act="delvisit">Delete this job</button>` : `<div class="card tight"><div class="small muted">Then remind me to…</div>
        <label class="check"><input type="checkbox" name="review" id="v-rev" ${ty === "Estimate" ? "" : "checked"}><span><span class="t">Ask for a review</span><br><span class="d">In 2 days</span></span></label>
        <label class="check"><input type="checkbox" name="checkin" id="v-chk" ${["Repair", "Install"].includes(ty) ? "checked" : ""}><span><span class="t">Check in</span><br><span class="d">In a week, to make sure it's running right</span></span></label>
        <label class="check"><input type="checkbox" name="quote" id="v-quo" ${ty === "Estimate" ? "checked" : ""}><span><span class="t">Follow up on the quote</span><br><span class="d">In 3 days</span></span></label>
        ${plan ? `<label class="check"><input type="checkbox" name="advance" id="v-adv" ${ty === "Maintenance" ? "checked" : ""}><span><span class="t">Schedule the next tune-up</span><br><span class="d">${esc(c.plan.interval)} months out</span></span></label>` : ""}</div>`}
      ${actions(m.v ? "Save" : "Save job")}</form>`;
  } else if (m.type === "appt") {
    const x = m.a || {}, md = c ? maintDue(c) : null;
    const date = x.date || m.date || (md && md.date > today() ? md.date : addDays(today(), 1));
    const ty = x.type || "Maintenance";
    title = m.a ? "Booked visit" : "Book a visit";
    body = `<form class="stack" data-form="appt">${c ? `<div class="muted">${esc(c.name)}${c.address ? " · " + esc(c.address) : ""}</div>` : `<label class="field"><span>Customer</span><select name="cid" id="ap-c" required><option value="">Choose…</option>${S.customers.slice().sort((p, q) => String(p.name).localeCompare(q.name)).map((y) => `<option value="${y.id}">${esc(y.name)}</option>`).join("")}</select></label>`}
      <div class="seg" role="radiogroup" aria-label="Visit type">${VISIT_TYPES.map((v) => `<label><input type="radio" name="type" value="${v}" ${ty === v ? "checked" : ""}><span>${VISIT_LABEL[v]}</span></label>`).join("")}</div>
      <div class="grid2"><label class="field"><span>Date</span><input type="date" name="date" id="ap-date" required value="${esc(date)}"></label>
      <label class="field"><span>Time</span><input type="time" name="time" id="ap-time" step="900" value="${esc(x.time || "09:00")}"></label></div>
      <label class="field"><span>How long</span><select name="minutes" id="ap-len">${[[30, "30 minutes"], [60, "1 hour"], [90, "1½ hours"], [120, "2 hours"], [180, "3 hours"], [240, "Half day"], [480, "Full day"]].map(([v, l]) => `<option value="${v}" ${Number(x.minutes || 60) === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label class="field"><span>Note</span><input type="text" name="note" id="ap-note" value="${esc(x.note)}" placeholder="Bring 16x25x1 filter, side door"></label>
      ${m.a ? `<button type="button" class="btn danger" data-act="delappt">Cancel this visit</button>` : ""}
      ${actions(m.a ? "Save" : "Book visit")}</form>`;
  } else if (m.type === "due") {
    const md = maintDue(c), on = c.plan && c.plan.active;
    title = "Next tune-up";
    body = `<form class="stack" data-form="due"><div class="muted">${esc(c.name)}</div>
      <label class="field"><span>Date</span><input type="date" name="date" id="du-date" required value="${esc(md ? md.date : addDays(today(), 14))}"></label>
      <div class="small muted">${on ? `After each logged tune-up, the next one is set ${esc(c.plan.interval)} months later.` : "Reminders and the calendar use this date. Logging a tune-up resets it to a year later."}</div>
      ${!on && c.nextTuneUp ? `<button type="button" class="btn" data-act="due-clear">Use the usual schedule instead</button>` : ""}
      ${actions("Save")}</form>`;
  } else if (m.type === "install") {
    const k = installKind();
    title = k === "installed" ? "Installed" : isPhone() ? "Install on this phone" : "Install the app";
    body = `<div class="stack">${k === "installed" ? "" : `<div class="install-why"><div>${icon("today", 20)}<span>Opens from your home screen like any app</span></div><div>${icon("bell", 20)}<span>Morning summary notifications${isIOS() ? " (iPhone needs this step)" : ""}</span></div><div>${icon("download", 20)}<span>Works with no signal, and updates itself</span></div></div>`}
      ${installStepsHtml()}
      ${k === "prompt" ? `<button class="btn primary block" data-act="install-now">${icon("download", 18)} Install ${esc(PLATFORM)}</button>` : `<button class="btn block" data-act="close">${k === "installed" ? "Close" : "Got it"}</button>`}
      ${k !== "installed" && !isPhone() ? `<div class="small muted">On your phone, open <strong>${esc(location.host)}</strong> and choose Install in Settings.</div>` : ""}</div>`;
  } else if (m.type === "calsync") {
    const tok = S.org.calendar_token || (DEMO ? "demo0000000000000000000000000000demo" : "");
    const base = (CFG.workerUrl || "https://your-reminder-service.workers.dev").replace(/\/$/, "");
    const https = `${base}/cal/${tok}.ics`, webcal = https.replace(/^https?:/, "webcal:");
    title = "Sync with your phone's calendar";
    body = tok ? `<div class="stack"><p class="muted small">Add ${esc(S.org.name)}'s calendar to the calendar app you already use. Booked visits, tune-ups due, follow-ups and warranty dates show up there and update by themselves.</p>
      <div class="msg-actions"><a class="btn primary" href="${esc(webcal)}">${icon("calendar", 18)} iPhone / Mac</a><a class="btn" href="https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}" target="_blank" rel="noopener">Google Calendar</a></div>
      <label class="field"><span>Calendar link</span><input type="text" readonly value="${esc(https)}" id="cal-link" onfocus="this.select()"></label>
      <button class="btn" data-act="copy" data-text="${esc(https)}">${icon("copy", 18)} Copy link</button>
      <div class="card tight"><div class="small"><p style="margin:12px 0 6px"><strong>iPhone:</strong> tap <b>iPhone / Mac</b>, then <b>Subscribe</b>. Or Settings → Apps → Calendar → Calendar Accounts → Add Account → Other → Add Subscribed Calendar, and paste the link.</p>
      <p style="margin:6px 0"><strong>Android / Google:</strong> on a computer, open Google Calendar → Other calendars <b>+</b> → From URL, paste the link. It then appears on your phone.</p>
      <p style="margin:6px 0 12px"><strong>Outlook:</strong> Add calendar → Subscribe from web → paste the link.</p></div></div>
      <p class="small muted">Phones check for changes on their own schedule: iPhone about every hour (you can change this in Calendar settings), Google Calendar can take several hours. Changes always show right away here in ${esc(PLATFORM)}.</p>
      <p class="small muted">Anyone with this link can see these dates and customer names, so only share it with your team.${canAdmin() ? ` <button class="btn sm quiet" data-act="cal-rotate">Get a new link</button>` : ""}</p></div>`
      : `<p class="muted">Calendar sync isn't available yet. Ask your administrator to update ${esc(PLATFORM)}.</p>`;
  } else if (m.type === "admin-trial") {
    const o = S.admin.orgs.find((x) => x.id === m.orgId);
    title = "Free trial";
    body = `<form class="stack" data-form="admin-trial"><div class="muted">${esc(o.name)}</div>
      <label class="field"><span>Trial ends</span><input type="date" name="date" id="at-date" required value="${esc(o.trial_ends_at && daysUntil(o.trial_ends_at) > 0 ? o.trial_ends_at.slice(0, 10) : addDays(today(), 14))}"></label>
      <div class="chips wrap">${[["+ 7 days", 7], ["+ 14 days", 14], ["+ 30 days", 30]].map(([l, n]) => `<button type="button" data-act="setdue-at" data-n="${n}">${l}</button>`).join("")}</div>
      <div class="small muted">Unlocks the company until this date if its trial had ended.</div>${actions("Save")}</form>`;
  } else if (m.type === "admin-user") {
    const u = S.admin.users.find((x) => x.id === m.uid);
    title = u.full_name || u.email;
    const row = (l, v) => `<div class="ukv"><span class="muted">${l}</span><span>${v}</span></div>`;
    body = `<div class="stack"><div class="muted">${esc(u.email)}${u.is_admin ? " · Platform admin" : ""}${u.suspended ? " · <strong>Suspended</strong>" : ""}</div>
      <div class="card tight">
        ${row("Signed up", esc(u.created_at ? `${fmtIso(u.created_at)} (${ago(u.created_at)})` : "—"))}
        ${row("Email confirmed", u.email_confirmed_at ? esc(fmtIso(u.email_confirmed_at)) : "Not yet")}
        ${row("Last signed in", esc(u.last_sign_in_at ? `${fmtIso(u.last_sign_in_at)} (${ago(u.last_sign_in_at)})` : "Never"))}
        ${row("Last active in the app", esc(u.last_seen_at ? ago(u.last_seen_at) : "Not recorded yet"))}
        ${row("Accepted terms", u.terms_accepted_at ? esc(fmtIso(u.terms_accepted_at)) : "Not yet")}
      </div>
      <div class="small muted">"Last signed in" only changes when they type their password; the app keeps people signed in, so "last active" shows real use.</div>
      <div class="list">${u.orgs.map((o) => `<div class="item"><div class="body"><div class="title">${esc(o.name)}</div><div class="sub wrap">${esc(ROLE_NAME[o.role] || o.role)} · joined ${esc(fmtIso(o.joined))} · active ${esc(ago(o.last_seen))}</div></div><button class="icon-btn plain" data-act="admin-unlink" data-org="${o.org_id}" data-uid="${u.id}" data-email="${esc(u.email)}" aria-label="Remove from ${esc(o.name)}">${icon("x", 18)}</button></div>`).join("") || `<div class="empty small">Not in any company.</div>`}</div>
      <button class="btn" data-act="admin-linkuser" data-email="${esc(u.email)}">${icon("plus", 18)} Add to a company</button>
      ${u.is_admin || (S.me && u.id === S.me.id) ? "" : `<div class="row-btns">${u.suspended ? `<button class="btn" data-act="admin-user-act" data-uid="${u.id}" data-v="unsuspend">Unsuspend</button>` : `<button class="btn" data-act="admin-user-act" data-uid="${u.id}" data-v="suspend">Suspend sign-in</button>`}<button class="btn danger" data-act="admin-user-act" data-uid="${u.id}" data-v="delete">Delete account</button></div>`}</div>`;
  } else if (m.type === "fu") {
    title = "Add a to-do";
    body = `<form class="stack" data-form="fu">${c ? `<div class="muted">${esc(c.name)}</div>` : ""}
      <label class="field"><span>What</span><input type="text" name="note" id="f-note" placeholder="Call back about the humidifier quote" required></label>
      <div class="field"><span>When</span><div class="chips wrap">${[["Tomorrow", 1], ["In 3 days", 3], ["Next week", 7], ["In a month", 30]].map(([l, n], i) => `<button type="button" data-act="setdue" data-n="${n}" aria-pressed="${i === 1}">${l}</button>`).join("")}</div><input type="date" name="due" id="f-due" required value="${addDays(today(), 3)}"></div>
      ${actions("Add")}</form>`;
  } else if (m.type === "msg") {
    title = "Message " + (c ? firstName(c.name) : "");
    const d = m.d;
    const direct = c && c.email && emailReady();
    const textBtn = c && c.phone && canText() ? `<a class="btn primary" data-act="send" data-ch="sms" href="#">${icon("message", 18)} Text</a>` : "";
    const emailBtn = c && c.email ? `<button class="btn ${textBtn ? "" : "primary"}" data-act="send" data-ch="email" id="m-email">${icon("mail", 18)} ${direct ? "Send email" : "Email"}</button>` : "";
    body = `<div class="stack"><label class="field"><span>Type of message</span><select id="m-tpl">${Object.entries(DRAFT_LABEL).map(([k, l]) => `<option value="${k}" ${m.tpl === k ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      ${c && c.email ? `<label class="field"><span>Email subject</span><input type="text" id="m-subj" value="${esc(d.subject)}"></label>` : ""}
      <label class="field"><span>Message</span><textarea id="m-text" style="min-height:170px">${esc(d.body)}</textarea></label>
      <div class="msg-actions">${textBtn}${emailBtn}<button class="btn" data-act="copymsg">${icon("copy", 18)} Copy</button></div>
      ${c && c.email ? `<div class="small muted">${direct ? `Sends right away to ${esc(c.email)}${S.integ && S.integ.gmail ? ` from ${esc(S.integ.gmail)}` : ""}.` : `Opens your email app. To send straight from ${esc(PLATFORM)}, connect your email in Settings → Reminders.`}</div>` : ""}
      ${c && c.phone && !canText() ? `<div class="small muted">Texting works from your phone. On a computer, use Copy.</div>` : ""}
      ${c && !c.phone && !c.email ? `<div class="small muted">Add a phone number or email to send this.</div>` : ""}</div>`;
  } else if (m.type === "consent") {
    const an = (c && c.autoNotify) || {};
    title = "Automatic reminders";
    body = `<form class="stack" data-form="consent"><p class="muted">${esc(S.org.name)} will send ${esc(firstName(c.name))} tune-up reminders, review requests and check-ins automatically.</p>
      <div class="card tight">
      <label class="check"><input type="checkbox" name="email" id="cn-email" ${c.email ? (an.email !== false ? "checked" : "") : "disabled"}><span><span class="t">By email</span><br><span class="d">${c.email ? esc(c.email) : "No email on file"}</span></span></label>
      <label class="check"><input type="checkbox" name="sms" id="cn-sms" ${c.phone ? (an.sms !== false ? "checked" : "") : "disabled"}><span><span class="t">By text</span><br><span class="d">${c.phone ? esc(c.phone) : "No phone on file"}</span></span></label></div>
      <label class="check consent"><input type="checkbox" name="agree" id="cn-agree" required><span><span class="t">${esc(firstName(c.name))} said yes to getting reminders</span><br><span class="d">Required by Canada's anti-spam law (CASL). We save today's date as proof.</span></span></label>
      ${actions("Turn on")}</form>`;
  } else if (m.type === "confirm") {
    title = m.title;
    body = `<form class="stack" data-form="confirm"><p class="muted">${esc(m.text)}</p><div class="sheet-actions"><button class="btn" type="button" data-act="close">Cancel</button><button class="btn danger-solid" type="submit">${esc(m.yes || "Delete")}</button></div></form>`;
  } else if (m.type === "orgs") {
    title = "Your companies";
    body = `<div class="list">${S.orgs.map((o) => `<button class="item link" data-act="switch" data-org="${o.id}">${orgMark(o, 34)}<div class="body"><div class="title">${esc(o.name)}</div><div class="sub">${ROLE_NAME[o.role] || ""}</div></div>${S.org && o.id === S.org.id ? icon("check", 20) : ""}</button>`).join("")}</div>
      ${(S.me && S.me.isAdmin) || CFG.allowSelfSignup ? `<button class="btn block" data-act="neworg-sheet">${icon("plus", 18)} Start another company</button>` : ""}`;
  } else if (m.type === "neworg") {
    title = "New company";
    body = `<form class="stack" data-form="neworg"><label class="field"><span>Company name</span><input type="text" name="name" id="no-name2" required></label>${actions("Create")}</form>`;
  } else if (m.type === "addmember") {
    title = m.orgName ? `Add to ${m.orgName}` : "Add someone";
    body = `<form class="stack" data-form="addmember"><label class="field"><span>Their email</span><input type="email" name="email" id="am-email" required value="${esc(m.email || "")}" autocomplete="off"></label>
      ${m.pickOrg ? `<label class="field"><span>Company</span><select name="org" id="am-org">${S.admin.orgs.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("")}</select></label>` : ""}
      <div class="field"><span>What can they do?</span>${roleSeg("role", m.role || "tech")}</div>
      ${actions("Add")}</form>`;
  } else if (m.type === "invite-link") {
    title = m.emailed ? "Invite emailed" : "Invite ready";
    body = `<div class="stack"><p class="muted">${m.emailed ? `We emailed ${esc(m.email)} an invite to ${esc(m.orgName)}.` : `${esc(m.email)} doesn't have an account yet.`} They'll join automatically when they sign up with that email. You can also send them this link:</p>
      <input type="text" readonly value="${esc(m.link)}" id="inv-link" onfocus="this.select()">
      <div class="msg-actions"><button class="btn primary" data-act="copy" data-text="${esc(m.link)}">${icon("copy", 18)} Copy link</button><a class="btn" href="${mailHref(m.email, `Join ${S.org ? S.org.name : PLATFORM}`, `You've been added to ${m.orgName || (S.org && S.org.name)}. Set up your account here: ${m.link}`)}">${icon("mail", 18)} Email it</a></div>
      <button class="btn" data-act="close">Done</button></div>`;
  } else if (m.type === "member") {
    title = m.email;
    body = `<div class="stack">${m.pending ? `<p class="muted">Invited. They haven't signed up yet.</p>${m.token ? `<button class="btn" data-act="copy" data-text="${esc(inviteLink(m.token))}">${icon("copy", 18)} Copy invite link</button>` : ""}<button class="btn danger" data-act="cancel-invite" data-email="${esc(m.email)}">Cancel invite</button>`
      : `<div class="field"><span>What can they do?</span>${roleSeg("mrole", m.role).replace(/name="mrole"/g, `name="mrole" data-act="setrole" data-uid="${esc(m.uid)}"`)}</div>
        <button class="btn danger" data-act="remove-member" data-uid="${esc(m.uid)}" data-email="${esc(m.email)}">Remove from ${esc(S.org.name)}</button>`}
      <button class="btn" data-act="close">Done</button></div>`;
  } else if (m.type === "admin-neworg") {
    title = "Create a company";
    body = `<form class="stack" data-form="admin-neworg"><label class="field"><span>Company name</span><input type="text" name="name" id="an-name" required></label>
      <label class="field"><span>Their admin's email</span><input type="email" name="owner" id="an-owner" placeholder="jayden@greenleafmech.com"></label>
      <div class="small muted">They become the company's admin. If they already have an account they're linked now; if not, they're linked when they sign up with this email. The first time they sign in, they're asked to add their logo, colours and contact details.</div>
      ${actions("Create")}</form>`;
  } else if (m.type === "plan-pick") {
    const on = c && c.plan && c.plan.active, s0 = settings(), ps = plans();
    const cur = on ? (ps.find((p) => p.id === c.plan.planId) || ps[0]) : ps[0];
    title = on ? "Change plan" : "Sign up for a plan";
    body = `<form class="stack" data-form="planpick"><div class="role-pick">${ps.map((p) => `<label class="role-opt"><input type="radio" name="plan" value="${esc(p.id)}" ${cur && cur.id === p.id ? "checked" : ""}><span><strong>${esc(p.name)}</strong><br><span class="d">${money(p.price, s0.currency)}/yr · tune-up every ${esc(p.interval)} months</span></span></label>`).join("")}</div>
      <label class="field"><span>${on ? "Next tune-up" : "First tune-up"}</span><input type="date" name="date" id="pp-date" required value="${esc(on && c.plan.nextDue ? c.plan.nextDue : firstTuneUp(c, cur))}"></label>
      <div class="small muted" id="pp-hint">${on ? "Changing plans switches them to the new price and keeps this date unless you change it." : firstTuneUpHint(c, cur)}</div>
      ${on ? `<button type="button" class="btn danger" data-act="endplan" data-id="${c.id}">End their plan</button>` : ""}
      ${actions(on ? "Save" : "Sign up")}</form>`;
  } else if (m.type === "plan-edit") {
    const p = m.p || { name: "", price: settings().planPrice || 199, interval: 6 }, members = m.p ? planMembers(m.p).length : 0;
    title = m.p ? "Edit plan" : "New plan";
    body = `<form class="stack" data-form="plan">
      <label class="field"><span>Plan name</span><input type="text" name="name" id="pl-name" required value="${esc(p.name)}" placeholder="e.g. Gold Comfort Plan"></label>
      <div class="grid2"><label class="field"><span>Price per year</span><input type="number" min="0" step="1" name="price" id="pl-price" required value="${esc(p.price)}" inputmode="decimal"></label>
      <label class="field"><span>Tune-up every</span><select name="interval" id="pl-int">${[3, 4, 6, 12].map((n) => `<option value="${n}" ${Number(p.interval) === n ? "selected" : ""}>${n} months</option>`).join("")}</select></label></div>
      ${members ? `<label class="check consent"><input type="checkbox" name="applyAll" id="pl-all"><span><span class="t">Also update the ${members} current member${members === 1 ? "" : "s"}</span><br><span class="d">Leave unticked to keep existing members on their current price and schedule.</span></span></label>` : ""}
      ${m.p ? `<button type="button" class="btn danger" data-act="plan-del">Remove this plan</button>` : ""}
      ${actions(m.p ? "Save" : "Add plan")}</form>`;
  } else if (m.type === "gmail") {
    const g = S.integ && S.integ.gmail;
    title = "Email with Gmail";
    body = `<form class="stack" data-form="gmail"><p class="muted small">Automatic reminders are sent from your own Gmail address, free (up to 500 a day). Customers see your company name and can reply to you.</p>
      <ol class="small steps-list"><li>Sign in to the Gmail account you want to send from and turn on <strong>2-Step Verification</strong> (Google Account → Security).</li>
      <li>Open <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">myaccount.google.com/apppasswords</a>, name it "${esc(PLATFORM)}" and tap Create.</li>
      <li>Copy the 16-letter password Google shows and paste it below.</li></ol>
      <label class="field"><span>Gmail address</span><input type="email" name="address" id="gm-addr" required value="${esc(g || "")}" placeholder="yourcompany@gmail.com" autocomplete="off"></label>
      <label class="field"><span>App password</span><input type="password" name="password" id="gm-pass" autocomplete="off" placeholder="${g ? "Saved. Paste a new one to replace it" : "abcd efgh ijkl mnop"}" ${g ? "" : "required"}></label>
      ${g ? `<div class="row-btns"><button type="button" class="btn" data-act="gmail-test">Send me a test email</button><button type="button" class="btn danger" data-act="gmail-off">Disconnect</button></div>` : ""}
      ${actions(g ? "Save" : "Connect")}</form>`;
  } else if (m.type === "sms") {
    title = "Text messages";
    body = `<form class="stack" data-form="sms"><p class="muted small">Texts go out from a spare Android phone with a SIM, using the free textbee app. It costs whatever your phone plan charges (often nothing).</p>
      <ol class="small steps-list"><li>On the Android phone, install <strong>textbee</strong> from textbee.dev and sign in.</li><li>In the textbee dashboard, create an API key.</li><li>Paste it here. Keep the phone plugged in and on Wi-Fi.</li></ol>
      <label class="field"><span>textbee API key</span><input type="password" name="key" id="sms-key" autocomplete="off" placeholder="${S.integ && S.integ.sms ? "Saved. Paste a new key to replace it" : ""}"></label>
      <label class="field"><span>Device ID <span class="muted">(optional)</span></span><input type="text" name="device" id="sms-dev" autocomplete="off"></label>
      ${S.integ && S.integ.sms ? `<button type="button" class="btn danger" data-act="sms-off">Turn off texts</button>` : ""}
      ${actions("Save")}</form>`;
  } else if (m.type === "season") {
    title = (season() === "heat" ? "Heating" : "Cooling") + " season";
    const list = seasonTargets();
    body = `<div class="list">${list.map((x) => `<div class="item" data-act="open" data-id="${x.id}"><div class="body"><div class="title">${esc(x.name)}</div><div class="sub">${esc(x.phone || "No phone")}</div></div><button class="icon-btn" data-act="msg" data-id="${x.id}" data-tpl="${x.plan && x.plan.active ? "maint" : "winback"}" aria-label="Message">${icon("message", 20)}</button></div>`).join("")}</div>
      <button class="btn block" data-act="copy" data-text="${esc(list.filter((x) => x.phone).map((x) => x.name + ": " + x.phone).join("\n"))}">${icon("copy", 18)} Copy all phone numbers</button>`;
  }
  root.innerHTML = `<div class="sheet-wrap" data-act="backdrop"><div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="grabber"></div><div class="sheet-h"><h2>${esc(title)}</h2><button class="icon-btn plain" data-act="close" aria-label="Close">${icon("x", 20)}</button></div>${body}</div></div>`;
}
const inviteLink = (t) => `${location.origin}/?invite=${t}`;

/* ================================================================ events */
function toast(t) { const r = $("#toastRoot"); r.innerHTML = `<div class="toast" role="status">${esc(t)}</div>`; clearTimeout(toast._t); toast._t = setTimeout(() => (r.innerHTML = ""), 3600); }
async function copy(text) { try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("Couldn't copy. Press and hold to copy instead."); } }
const busy = async (fn) => { try { await fn(); } catch (e) { toast(e.message || String(e)); } };

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]"); if (!el) return;
  const a = el.dataset.act, id = el.dataset.id;
  if (a === "backdrop") { if (ev.target === el) closeSheet(); return; }
  if (["auto-toggle", "push-toggle", "setrole"].includes(a)) return; // handled on change
  if (el.tagName === "A" && el.getAttribute("href") === "#") ev.preventDefault();
  if (EDIT_ACTS.has(a) && !canEdit()) { ev.stopPropagation(); toast("You have view-only access. Ask an admin if you need to make changes."); return; }
  if (el.closest(".icon-btn, .btn, .eq") && el.closest("[data-act='open']") && el.closest("[data-act='open']") !== el) ev.stopPropagation();
  switch (a) {
    case "close": closeSheet(); break;
    case "subscribe": busy(async () => { el.disabled = true; const r = await S.be.checkout(S.org.id, el.dataset.interval); if (DEMO) { toast("In the real app this opens Stripe's secure checkout."); el.disabled = false; return; } location.href = r.url; }); break;
    case "portal": busy(async () => { const r = await S.be.billingPortal(S.org.id); if (DEMO) { toast("In the real app this opens Stripe's billing page."); return; } location.href = r.url; }); break;
    case "switch-interval": { const iv = el.dataset.interval; openSheet({ type: "confirm", title: `Switch to ${iv === "year" ? "yearly" : "monthly"}?`, text: iv === "year" ? "You'll be charged the yearly price now, minus credit for the unused part of this month." : "You'll switch to monthly billing, with credit for the unused part of your year applied to future invoices.", yes: "Switch", run: () => busy(async () => { await S.be.switchInterval(S.org.id, iv); toast("Plan switched"); await loadBilling(); }) }); break; }
    case "accept-terms": { if (!$("#t-agree").checked) { toast("Tick the box to agree first."); break; } busy(async () => { await S.be.acceptTerms(CFG.termsVersion); S.me.termsVersion = CFG.termsVersion; LS.set("inf_me", S.me); await afterSignIn(); }); break; }
    case "tour": startTour(); break;
    case "imp-start": S.impKind = el.dataset.v; if (!S.imp || S.imp.stage !== "running") S.imp = null; break;
    case "imp-kind": ev.preventDefault(); S.impKind = el.dataset.v; render(); break;
    case "imp-reset": case "imp-again": S.imp = null; render(); window.scrollTo(0, 0); break;
    case "imp-showall": S.imp.showAll = true; render(); break;
    case "imp-more": S.imp.more[el.dataset.k] = true; render(true); break;
    case "imp-all": { const k = el.dataset.k, all = !!el.dataset.v, P = S.imp.plan, n = (k === "chg" ? P.changes : k === "jchg" ? P.changed : k === "del" ? P.missing : P.missing).length;
      if (k === "chg" || k === "jchg") S.imp.off[k] = all ? new Set() : new Set([...Array(n).keys()]); else S.imp.on[k] = all ? new Set([...Array(n).keys()]) : new Set();
      render(true); break; }
    case "camp-new": S.camp = null; break;
    case "camp-group": { const D = campDraft(); D.group = el.dataset.v; D.previewIdx = 0; render(true); break; }
    case "camp-out": campDraft().showOut = !campDraft().showOut; render(true); break;
    case "camp-prev": { const D = campDraft(), n = campAudience().yes.length; D.previewIdx = (D.previewIdx + Number(el.dataset.v) + n) % Math.max(1, n); render(true); break; }
    case "camp-tag": { const ta = $("#camp-body"), tag = `{${el.dataset.v}}`, D = campDraft(); const at = ta.selectionStart ?? ta.value.length; D.body = ta.value.slice(0, at) + tag + ta.value.slice(ta.selectionEnd ?? at); render(true); const t2 = $("#camp-body"); t2.focus(); t2.setSelectionRange(at + tag.length, at + tag.length); break; }
    case "camp-test": busy(async () => { const D = campDraft(), A = campAudience(); const r = await S.be.testCampaign(S.org.id, { subject: D.subject, body: D.body, customerId: (A.yes[D.previewIdx] || {}).id }); toast(r && r.ok ? `Test sent to ${S.me.email}` : (r && r.detail) || "The test didn't send. Check the email account in Settings → Reminders."); }); break;
    case "camp-send": { const A = campAudience(), D = campDraft(), n = A.yes.length;
      openSheet({ type: "confirm", title: D.when === "later" ? `Schedule this email for ${n} customer${n === 1 ? "" : "s"}?` : `Send this email to ${n} customer${n === 1 ? "" : "s"}?`, text: `Subject: “${D.subject.trim()}”. ${n > campLimit() ? `Up to ${campLimit()} go out a day, so it'll take about ${Math.ceil(n / campLimit())} days. ` : ""}You can cancel while it's sending.`, yes: D.when === "later" ? "Schedule" : "Send", run: () => busy(campSend) }); break; }
    case "camp-cancel": openSheet({ type: "confirm", title: "Cancel this campaign?", text: "Emails already sent can't be unsent. Everyone still waiting won't get it.", yes: "Cancel campaign", run: () => busy(async () => { await S.be.cancelCampaign(el.dataset.id); toast("Cancelled"); await loadCampaigns(); }) }); break;
    case "camp-dup": { const c = S.campaigns.find((x) => x.id === el.dataset.id); S.camp = null; const D = campDraft(); D.subject = c.subject; D.body = c.body; D.tpl = ""; go("campaigns/new"); break; }
    case "camp-filter": S.campFilter = el.dataset.v; render(true); break;
    case "qb-connect": busy(async () => { const r = await S.be.qbConnect(S.org.id); if (DEMO) { toast("In the real app this opens the QuickBooks sign-in."); S.qb = await S.be.qbStatus(S.org.id); await refresh(true); render(); return; } location.href = r.url; }); break;
    case "qb-sync": busy(async () => { S.qb = { ...S.qb, syncing: true }; render(true); const r = await S.be.qbSync(S.org.id); await refresh(true); await loadQb(); toast(r && r.error ? `Sync problem: ${r.error}` : r && r.skipped ? "A sync is already running." : "Up to date with QuickBooks"); }); break;
    case "qb-disconnect": openSheet({ type: "confirm", title: "Disconnect QuickBooks?", text: `Changes in QuickBooks will stop coming into ${PLATFORM}. Everything already here stays. You can reconnect anytime.`, yes: "Disconnect", run: () => busy(async () => { await S.be.qbDisconnect(S.org.id); S.qb = null; toast("QuickBooks disconnected"); render(); }) }); break;
    case "qb-keep": qbResolve(el.dataset.id, el.dataset.v, false); toast("Kept"); break;
    case "qb-del": { const id = el.dataset.id, v = el.dataset.v, c = byId(id); openSheet({ type: "confirm", title: v ? "Delete this job?" : `Delete ${c ? c.name : "this customer"}?`, text: v ? "It's removed from their service history." : "Their equipment, jobs and to-dos are deleted too.", yes: "Delete", run: () => { qbResolve(id, v, true); toast("Deleted"); } }); break; }
    case "qb-copylog": { const t = (S.qb.error_log || []).map((x) => JSON.stringify(x)).join("\n"); navigator.clipboard.writeText(t).then(() => toast("Copied"), () => toast("Couldn't copy")); break; }
    case "qb-keep-all": { const R = qbReview(); R.custs.forEach((c) => qbResolve(c.id, null, false)); R.jobs.forEach(({ c, v }) => qbResolve(c.id, v.id, false)); toast("All kept"); break; }
    case "qb-del-all": { const R = qbReview(); openSheet({ type: "confirm", title: `Delete all ${R.n}?`, text: "Everything listed is deleted here too, including those customers' equipment, jobs and to-dos.", yes: "Delete all", run: () => { R.custs.forEach((c) => qbResolve(c.id, null, true)); R.jobs.forEach(({ c, v }) => qbResolve(c.id, v.id, true)); toast("Deleted"); } }); break; }
    case "imp-run": { const I = S.imp, nDel = I.kind === "history" ? I.on.jdel.size : I.on.del.size;
      if (nDel) openSheet({ type: "confirm", title: `Delete ${nDel} ${I.kind === "history" ? (nDel === 1 ? "job" : "jobs") : (nDel === 1 ? "customer" : "customers")}?`, text: I.kind === "history" ? "The ticked jobs are removed from service history. You can undo the whole import afterwards." : "The ticked customers are deleted along with their equipment, jobs and to-dos. You can undo the whole import afterwards.", yes: "Delete and import", run: impRun });
      else impRun(); break; }
    case "imp-undo": openSheet({ type: "confirm", title: "Undo this import?", text: "Removes the customers and jobs it added and puts back details it filled in. Changes you've made to those customers since will be lost.", yes: "Undo import", run: impUndo }); break;
    case "install": openSheet({ type: "install", noFocus: true }); break;
    case "install-now": { const fromTour = !!S.tour; const ok = await installNow(); if (ok) { closeSheet(); if (fromTour) tourStep(S.tour.i + 1, 1); } break; }
    case "tour-skip": { const steps = tourSteps(), ch = steps[S.tour.i].ch; let j = S.tour.i; while (steps[j] && steps[j].ch === ch) j++; tourStep(j, 1); break; }
    case "tour-next": tourStep(S.tour.i + 1, 1); break;
    case "tour-back": tourStep(S.tour.i - 1, -1); break;
    case "tour-done": endTour(); break;
    case "tour-cta": { const a = el.dataset.cta; endTour(true); if (a === "gmail-setup") openSheet({ type: "gmail" }); else if (a === "sms-setup") openSheet({ type: "sms" }); else if (a === "qb") go("settings/quickbooks"); break; }
    case "gs-hide": LS.set("inf_gs_hidden_" + S.org.id, 1); render(); toast("Hidden. The App tour is in Settings → Help."); break;
    case "ins-tab": S.insTab = el.dataset.v; render(); window.scrollTo(0, 0); break;
    case "admin-filter": S.adminFilter = el.dataset.f; render(); break;
    case "admin-user-sort": S.adminUserSort = el.dataset.v; render(); break;
    case "admin-comp": busy(async () => { await S.be.adminSetComp(el.dataset.org, !!el.dataset.v); toast(el.dataset.v ? "Now a free account" : "Back to normal billing"); await loadAdmin(); }); break;
    case "admin-disable": { const o = S.admin.orgs.find((x) => x.id === el.dataset.org), off = !!el.dataset.v; const run = () => busy(async () => { await S.be.adminSetDisabled(o.id, off); toast(off ? `${o.name} turned off` : `${o.name} turned on`); await loadAdmin(); }); if (off) openSheet({ type: "confirm", title: `Turn off ${o.name}?`, text: "Everyone at this company loses access right away. Their data is kept, and you can turn it back on anytime.", yes: "Turn off", run }); else run(); break; }
    case "admin-trial": openSheet({ type: "admin-trial", orgId: el.dataset.org }); break;
    case "admin-user": openSheet({ type: "admin-user", uid: el.dataset.uid, noFocus: true }); break;
    case "admin-user-act": { const u = S.admin.users.find((x) => x.id === el.dataset.uid), act = el.dataset.v;
      const run = () => busy(async () => { await S.be.adminUser(u.id, act); closeSheet(); toast({ suspend: "Suspended", unsuspend: "Can sign in again", delete: "Account deleted" }[act]); await loadAdmin(); });
      if (act === "unsuspend") run(); else openSheet({ type: "confirm", title: act === "delete" ? `Delete ${u.email}?` : `Suspend ${u.email}?`, text: act === "delete" ? "Their login is deleted and they're removed from every company. Company data stays. This can't be undone." : "They can't sign in until you unsuspend them. Nothing is deleted.", yes: act === "delete" ? "Delete account" : "Suspend", run }); break; }
    case "admin-test-email": busy(async () => { const r = await S.be.testPlatformEmail(); toast(r.ok ? `Sent to ${S.me.email}` : r.detail || "That didn't work."); }); break;
    case "open": closeSheet(); go("c/" + id); break;
    case "back": history.length > 1 ? history.back() : go("customers"); break;
    case "filter": S.filter = el.dataset.f; render(); break;
    case "auth-mode": S.authMode = el.dataset.mode; S.authMsg = ""; render(); break;
    case "signout": await S.be.signOut(); for (const k of Object.keys(localStorage)) if (k.startsWith("inf_")) LS.del(k); S.org = null; S.me = null; S.screen = "auth"; S.authMode = "signin"; applyBrand(null); render(); break;
    case "recheck": afterSignIn(); break;
    case "newcust": openSheet({ type: "cust" }); break;
    case "editcust": openSheet({ type: "cust", c: byId(id), cid: id }); break;
    case "delcust": { const c = byId(id); openSheet({ type: "confirm", title: `Delete ${c.name}?`, text: "Their equipment, job history and to-dos are deleted too. This can't be undone.", run: () => { removeCustomer(id); go("customers"); } }); break; }
    case "addeq": openSheet({ type: "eq", cid: id }); break;
    case "editeq": openSheet({ type: "eq", cid: id, e: (byId(id).equipment || []).find((e) => e.id === el.dataset.eq) }); break;
    case "deleq": { const m = S.sheet; edit(m.cid, (c) => (c.equipment = c.equipment.filter((e) => e.id !== m.e.id))); closeSheet(); break; }
    case "visit": openSheet({ type: "visit", cid: id, vtype: el.dataset.type }); break;
    case "editvisit": openSheet({ type: "visit", cid: id, v: (byId(id).visits || []).find((v) => v.id === el.dataset.v) }); break;
    case "delvisit": { const m = S.sheet; edit(m.cid, (c) => (c.visits = c.visits.filter((v) => v.id !== m.v.id))); closeSheet(); toast("Job deleted"); break; }
    case "addfu": openSheet({ type: "fu", cid: id }); break;
    case "setdue-at": $("#at-date").value = addDays(today(), Number(el.dataset.n)); break;
    case "setdue": { $("#f-due").value = addDays(today(), Number(el.dataset.n)); el.parentElement.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", b === el)); break; }
    case "fudone": edit(id, (c) => { const f = c.followups.find((x) => x.id === el.dataset.fu); if (f) { f.done = true; f.doneAt = today(); } c.lastContact = today(); }); toast("Done ✓"); break;
    case "joinplan": { if (plans().length) openSheet({ type: "plan-pick", cid: id, noFocus: true }); else toast("Add a maintenance plan first in Settings."); break; }
    case "changeplan": openSheet({ type: "plan-pick", cid: id, noFocus: true }); break;
    case "book": openSheet({ type: "appt", cid: id || null, date: el.dataset.date }); break;
    case "editappt": { const c = byId(id); openSheet({ type: "appt", cid: id, a: (c.appointments || []).find((x) => x.id === el.dataset.appt) }); break; }
    case "apptdone": { const c = byId(id); openSheet({ type: "visit", cid: id, appt: (c.appointments || []).find((x) => x.id === el.dataset.appt) }); break; }
    case "delappt": { const m = S.sheet; edit(m.cid, (c) => (c.appointments = (c.appointments || []).filter((x) => x.id !== m.a.id))); closeSheet(); toast("Visit cancelled"); break; }
    case "editdue": openSheet({ type: "due", cid: id }); break;
    case "due-clear": { const m = S.sheet; edit(m.cid, (c) => { delete c.nextTuneUp; }); closeSheet(); toast("Back to the usual schedule"); break; }
    case "cal-prev": case "cal-next": { const [y, mo] = S.calMonth.split("-").map(Number); const d = new Date(y, mo - 1 + (a === "cal-next" ? 1 : -1), 1); S.calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; render(); break; }
    case "cal-today": S.calMonth = today().slice(0, 7); S.calDay = today(); render(); break;
    case "cal-day": S.calDay = el.dataset.date; render(); document.getElementById("cal-agenda")?.scrollIntoView({ behavior: "smooth", block: "start" }); break;
    case "cal-view": S.calView = el.dataset.v; render(); break;
    case "cal-filter": S.calFilter = el.dataset.f; render(); break;
    case "cal-sync": openSheet({ type: "calsync", noFocus: true }); break;
    case "cal-rotate": openSheet({ type: "confirm", title: "Get a new calendar link?", text: "The current link stops working. Anyone subscribed with it (including you) will need to subscribe again with the new one.", yes: "Get new link", run: () => busy(async () => { const tkn = await S.be.rotateCalendar(S.org.id); S.org = { ...S.org, calendar_token: tkn }; S.orgs = S.orgs.map((o) => (o.id === S.org.id ? { ...o, calendar_token: tkn } : o)); LS.set("inf_orgs", S.orgs); openSheet({ type: "calsync", noFocus: true }); toast("New link ready"); }) }); break;
    case "plan-new": openSheet({ type: "plan-edit" }); break;
    case "plan-edit": openSheet({ type: "plan-edit", p: plans().find((x) => x.id === el.dataset.plan) }); break;
    case "plan-del": { const p = S.sheet.p, n = planMembers(p).length; openSheet({ type: "confirm", title: `Remove ${p.name}?`, text: n ? `${n} customer${n === 1 ? " is" : "s are"} on this plan. They stay on it with their current price and schedule until you change or end their plan.` : "No customers are on this plan.", yes: "Remove plan", run: () => busy(async () => { await savePlans(plans().filter((x) => x.id !== p.id)); toast("Plan removed"); }) }); break; }
    case "gmail-setup": openSheet({ type: "gmail" }); break;
    case "gmail-test": busy(async () => { toast("Sending…"); const r = await S.be.testEmail(S.org.id); toast(r.ok ? `Sent. Check ${S.me.email}.` : r.detail || "That didn't work."); }); break;
    case "gmail-off": busy(async () => { await S.be.setGmail(S.org.id, "", ""); S.integ = { ...(S.integ || {}), gmail: null }; closeSheet(); render(); toast("Gmail disconnected"); }); break;
    case "endplan": closeSheet(); openSheet({ type: "confirm", title: "End their plan?", text: "They'll go back to a yearly reminder based on their last tune-up.", yes: "End plan", run: () => edit(id, (c) => (c.plan = { ...c.plan, active: false })) }); break;
    case "msg": { const c = byId(id); const e = (c.equipment || []).find((x) => x.id === el.dataset.eq); const tpl = el.dataset.tpl || "custom"; openSheet({ type: "msg", cid: id, tpl, eq: el.dataset.eq, d: draft(tpl, c, S.org, { e }), noFocus: true }); break; }
    case "send": {
      const m = S.sheet, c = byId(m.cid), body = $("#m-text").value, subject = ($("#m-subj") || {}).value || m.d.subject;
      const record = () => { if (canEdit()) edit(m.cid, (x) => { x.lastContact = today(); (x.contacts = x.contacts || []).push({ date: today(), tpl: m.tpl, channel: el.dataset.ch }); if (x.contacts.length > 50) x.contacts = x.contacts.slice(-50); }); };
      if (el.dataset.ch === "email" && emailReady() && !DEMO) {
        if (!body.trim()) { toast("Write a message first."); break; }
        el.disabled = true; el.innerHTML = `${icon("mail", 18)} Sending…`;
        try {
          const r = await S.be.sendEmail(S.org.id, c.id, c.email, subject, body);
          if (!r.ok) throw new Error(r.detail || "The email couldn't be sent.");
          record(); closeSheet(); toast(`Email sent to ${c.email}`);
        } catch (e) {
          toast(isNetwork(e) ? "You're offline. Try again when you have signal." : e.message);
          el.disabled = false; el.innerHTML = `${icon("mail", 18)} Send email`;
        }
        break;
      }
      if (el.dataset.ch === "email" && DEMO) { record(); closeSheet(); toast(`Email sent to ${c.email} (demo)`); break; }
      record(); closeSheet();
      location.href = el.dataset.ch === "sms" ? smsHref(c.phone, body) : mailHref(c.email, subject, body);
      if (el.dataset.ch === "email") toast("Opening your email app…");
      break;
    }
    case "copymsg": copy($("#m-text").value); break;
    case "copy": copy(el.dataset.text); break;
    case "season-all": openSheet({ type: "season" }); break;
    case "push-on": enablePush(); break;
    case "push-dismiss": LS.set("inf_push_dismiss_" + S.org.id, 1); render(); break;
    case "push-test": busy(async () => { const r = await S.be.testPush(S.org.id); toast(r.sent ? "Sent. Check your notifications." : "No phone is set up to receive it yet."); }); break;
    case "orgs": openSheet({ type: "orgs" }); break;
    case "switch": { const o = S.orgs.find((x) => x.id === el.dataset.org); closeSheet(); if (o && o.id !== S.org.id) { location.hash = "today"; await openOrg(o); } break; }
    case "neworg-sheet": openSheet({ type: "neworg" }); break;
    case "addmember": openSheet({ type: "addmember", orgId: S.org.id }); break;
    case "member": openSheet({ type: "member", uid: el.dataset.uid, email: el.dataset.email, pending: !!el.dataset.pending, token: el.dataset.token, role: el.dataset.role }); break;
    case "cancel-invite": busy(async () => { await S.be.cancelInvite(S.org.id, el.dataset.email); closeSheet(); toast("Invite cancelled"); loadTeam(); }); break;
    case "remove-member": openSheet({ type: "confirm", title: `Remove ${el.dataset.email}?`, text: `They'll lose access to ${S.org.name}. Their account stays, and you can add them back later.`, yes: "Remove", run: () => busy(async () => { await S.be.removeMember(S.org.id, el.dataset.uid); toast("Removed"); loadTeam(); S.be.syncSeats(S.org.id); }) }); break;
    case "sms-setup": openSheet({ type: "sms" }); break;
    case "sms-off": busy(async () => { await S.be.setSms(S.org.id, null, null); S.integ = { ...(S.integ || {}), sms: false }; closeSheet(); render(); toast("Texts turned off"); }); break;
    case "save-kinds": busy(async () => {
      const kinds = [...document.querySelectorAll("[id^='rm-k-']")].filter((x) => x.checked).map((x) => x.dataset.kind);
      await saveOrg({ settings: { ...settings(), autoKinds: kinds, remindDaysBefore: Number($("#rm-days").value) } }); toast("Saved");
    }); break;
    case "run": busy(async () => {
      const out = $("#runOut"); out.innerHTML = `<div class="small muted">Working…</div>`;
      const r = await S.be.runReminders(S.org.id, !!el.dataset.dry);
      const lines = r.sent.map((x) => `${esc(x.customer)}: ${esc(DRAFT_LABEL[x.kind] || x.kind)} by ${esc(x.channel)}`);
      out.innerHTML = `<div class="small">${el.dataset.dry ? "Would send today:" : "Sent:"}<br>${lines.join("<br>") || "Nothing due today."}${r.failed.length ? `<br><span class="bad-text">${r.failed.length} failed: ${esc(r.failed[0].detail)}</span>` : ""}${r.skipped.length ? `<br><span class="muted">${r.skipped.length} skipped (no email/phone or channel off)</span>` : ""}</div>`;
      if (!el.dataset.dry) refresh(true);
    }); break;
    case "exp-cust": exportCSV("customers.csv", ["Name", "Phone", "Email", "Address", "Source", "Plan", "Next tune-up", "Auto reminders", "Equipment", "Notes"], S.customers.map((c) => [c.name, c.phone, c.email, c.address, c.source, c.plan && c.plan.active ? "Yes" : "No", maintDue(c)?.date || "", c.autoNotify && c.autoNotify.on ? "Yes" : "No", (c.equipment || []).map((e) => `${e.type} ${e.brand || ""} ${e.installYear || ""}`.trim()).join("; "), c.notes])); break;
    case "exp-visits": exportCSV("service-history.csv", ["Date", "Customer", "Type", "What was done", "Notes", "Amount"], S.customers.flatMap((c) => (c.visits || []).map((v) => [v.date, c.name, v.type, v.summary, v.notes, v.amount])).sort((a, b) => (a[0] < b[0] ? 1 : -1))); break;
    case "exp-json": download(`${S.org.name.replace(/[^\w]+/g, "-")}-backup-${today()}.json`, JSON.stringify({ exported: new Date().toISOString(), org: S.org, customers: S.customers }, null, 2), "application/json"); break;
    case "admin-neworg": openSheet({ type: "admin-neworg" }); break;
    case "admin-addmember": { const o = S.admin.orgs.find((x) => x.id === el.dataset.org); openSheet({ type: "addmember", orgId: el.dataset.org, orgName: o && o.name }); break; }
    case "admin-linkuser": openSheet({ type: "addmember", email: el.dataset.email, pickOrg: true }); break;
    case "admin-unlink": openSheet({ type: "confirm", title: `Unlink ${el.dataset.email}?`, text: "They'll lose access to this company. Their account stays.", yes: "Unlink", run: () => busy(async () => { await S.be.removeMember(el.dataset.org, el.dataset.uid); toast("Unlinked"); loadAdmin(); S.be.syncSeats(el.dataset.org); }) }); break;
    case "admin-delorg": openSheet({ type: "confirm", title: `Delete ${el.dataset.name}?`, text: "This permanently deletes the company and all of its customers. People stay as users.", yes: "Delete company", run: () => busy(async () => { await S.be.deleteOrg(el.dataset.org); toast("Company deleted"); S.orgs = await S.be.myOrgs(S.me.id); go("admin"); loadAdmin(); }) }); break;
    case "admin-open": busy(async () => { const o = S.orgs.find((x) => x.id === el.dataset.org) || { ...(await S.be.org(el.dataset.org)), role: "admin" }; if (!S.orgs.some((x) => x.id === o.id)) S.orgs.push(o); location.hash = "today"; await openOrg(o); }); break;
    case "w-back": S.wizard.step--; render(); break;
    case "w-next": wizardNext(); break;
    case "w-color": S.wizard.d.brand_color = el.dataset.c; applyBrand({ ...S.org, ...S.wizard.d }); render(); break;
    case "w-nologo": S.wizard.d.logo = null; render(); break;
    case "co-color": busy(() => saveOrg({ brand_color: el.dataset.c })); break;
    case "co-nologo": busy(() => saveOrg({ logo: null })); break;
  }
});

document.addEventListener("change", async (ev) => {
  const t = ev.target;
  if (t.id === "camp-tpl") { const D = campDraft(), tp = TEMPLATES.find((x) => x.id === t.value); D.tpl = t.value; if (tp) { D.subject = tp.subject; D.body = tp.body; } render(true); return; }
  if (t.name === "camp-mode") { campDraft().mode = t.value; render(true); return; }
  if (t.name === "camp-when") { campDraft().when = t.value; render(true); return; }
  if (t.id === "camp-at") { campDraft().at = t.value; render(true); return; }
  if (t.dataset.campPick) { const D = campDraft(); if (t.checked) D.picked.add(t.dataset.campPick); else D.picked.delete(t.dataset.campPick); render(true); return; }
  if (t.id === "imp-file" && t.files && t.files[0]) { impLoad(t.files[0]); t.value = ""; return; }
  if (t.dataset.impCol) { const k = t.dataset.impCol; if (t.value === "") delete S.imp.map[k]; else { for (const x of Object.keys(S.imp.map)) if (S.imp.map[x] === Number(t.value)) delete S.imp.map[x]; S.imp.map[k] = Number(t.value); } impPlan(); render(true); return; }
  if (t.id === "imp-dates") { S.imp.dateOrder = t.value; impPlan(); render(true); return; }
  if (t.id === "imp-create") { S.imp.createMissing = t.checked; render(true); return; }
  if (t.dataset.impPick) {
    const k = t.dataset.impPick, i = Number(t.dataset.i), set = k === "chg" || k === "jchg" ? S.imp.off[k] : S.imp.on[k];
    const tickedMeansIn = !(k === "chg" || k === "jchg");
    if (t.checked === tickedMeansIn) set.add(i); else set.delete(i);
    render(true); return;
  }
  if (t.dataset.act === "auto-toggle" && !canEdit()) { t.checked = !t.checked; toast("You have view-only access."); return; }
  if (t.dataset.act === "auto-toggle") {
    const c = byId(t.dataset.id);
    if (t.checked) { t.checked = false; openSheet({ type: "consent", cid: c.id }); }
    else edit(c.id, (x) => { x.autoNotify = { ...(x.autoNotify || {}), on: false }; });
  }
  if (t.dataset.act === "push-toggle") { t.checked ? enablePush() : disablePush(); }
  if (t.dataset.act === "setrole") busy(async () => { await S.be.setRole(S.org.id, t.dataset.uid, t.value); toast("Role updated"); loadTeam(); });
  if (t.name === "plan" && S.sheet && S.sheet.type === "plan-pick") {
    const c = byId(S.sheet.cid), p = plans().find((x) => x.id === t.value);
    if (!(c.plan && c.plan.active) && p) { $("#pp-date").value = firstTuneUp(c, p); $("#pp-hint").textContent = firstTuneUpHint(c, p); }
  }
  if (t.id === "m-tpl") { const m = S.sheet, c = byId(m.cid); m.tpl = t.value; m.d = draft(m.tpl, c, S.org, { e: (c.equipment || []).find((x) => x.id === m.eq) }); $("#m-text").value = m.d.body; if ($("#m-subj")) $("#m-subj").value = m.d.subject; }
  if (t.name === "type" && S.sheet && S.sheet.type === "visit" && !S.sheet.v) {
    const ty = t.value, set = (i, v) => { const x = $("#" + i); if (x) x.checked = v; };
    set("v-rev", ty !== "Estimate"); set("v-chk", ["Repair", "Install"].includes(ty)); set("v-quo", ty === "Estimate"); set("v-adv", ty === "Maintenance");
  }
  if (t.id === "w-color") { S.wizard.d.brand_color = t.value; applyBrand({ ...S.org, ...S.wizard.d }); render(); }
  if (t.id === "co-color") busy(() => saveOrg({ brand_color: t.value }));
  if (t.id === "w-logo" || t.id === "co-logo") busy(async () => {
    const logo = await fileToLogo(t.files[0]);
    if (t.id === "w-logo") { S.wizard.d.logo = logo; render(); } else await saveOrg({ logo });
  });
});
document.addEventListener("input", (ev) => {
  const t = ev.target;
  if (t.id === "camp-subject") { campDraft().subject = t.value; const pos = t.selectionStart; render(true); const x = $("#camp-subject"); x.focus(); try { x.setSelectionRange(pos, pos); } catch {} return; }
  if (t.id === "camp-body") { campDraft().body = t.value; const pos = t.selectionStart, top = t.scrollTop; render(true); const x = $("#camp-body"); x.focus(); x.scrollTop = top; try { x.setSelectionRange(pos, pos); } catch {} return; }
  if (t.id === "camp-q") { campDraft().q = t.value; const pos = t.selectionStart; render(true); const x = $("#camp-q"); x.focus(); try { x.setSelectionRange(pos, pos); } catch {} return; }
  if (t.id === "au-q") { S.adminUserQ = t.value; const pos = t.selectionStart; render(); const s = $("#au-q"); s.focus(); try { s.setSelectionRange(pos, pos); } catch {} return; }
  if (t.id === "search") { S.q = t.value; const pos = t.selectionStart; render(); const s = $("#search"); s.focus(); try { s.setSelectionRange(pos, pos); } catch {} }
  if (t.dataset.w && S.wizard) { S.wizard.d[t.dataset.w] = t.value; if (t.dataset.w === "name") { const p = document.querySelector(".preview"); if (p) p.outerHTML = wizardPreview(S.wizard.d); } }
  if (t.dataset.ws && S.wizard) S.wizard.d.settings[t.dataset.ws] = t.type === "number" ? Number(t.value) : t.value;
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && S.sheet) closeSheet(); });

document.addEventListener("submit", async (ev) => {
  const f = ev.target.closest("form[data-form]"); if (!f) return;
  ev.preventDefault();
  const d = Object.fromEntries(new FormData(f).entries());
  const kind = f.dataset.form, m = S.sheet;
  const btn = f.querySelector("[type=submit]"); if (btn) btn.disabled = true;
  try {
    if (kind === "auth") {
      S.authMsg = "";
      const email = (d.email || "").trim();
      if (S.authMode === "signin") { const r = await S.be.signIn(email, d.password); S.user = r.user || (await S.be.session()).user; await afterSignIn(); }
      else if (S.authMode === "signup") {
        if (CFG.termsVersion && !d.agree) { S.authMsg = "Please agree to the Terms of Service to continue."; $("#authErr").textContent = S.authMsg; return; }
        if (CFG.termsVersion) LS.set("inf_terms_ok", CFG.termsVersion);
        const r = await S.be.signUp(email, d.password, (d.name || "").trim());
        if (r.session) { S.user = r.session.user; await afterSignIn(); }
        else { S.authMode = "check"; S.authMsg = `We sent a link to ${email}. Open it to confirm your email, then come back and sign in.`; render(); }
      } else if (S.authMode === "forgot") { await S.be.resetPassword(email); S.authMode = "check"; S.authMsg = `If ${email} has an account, a reset link is on its way.`; render(); }
      else if (S.authMode === "newpass") { await S.be.setPassword(d.password); toast("Password saved"); const s = await S.be.session(); S.user = s.user; await afterSignIn(); }
      return;
    }
    if (kind === "neworg") {
      const id = await S.be.createOrg(d.name.trim());
      S.orgs = await S.be.myOrgs(S.me.id); closeSheet();
      await openOrg(S.orgs.find((o) => o.id === id)); return;
    }
    if (kind === "confirm") { const run = m.run; closeSheet(); run && run(); return; }
    if (kind === "cust") {
      if (!d.name.trim()) return;
      const fields = { name: d.name.trim(), phone: d.phone.trim(), email: d.email.trim(), address: d.address.trim(), source: d.source, access: d.access, notes: d.notes };
      if (m.c) { edit(m.c.id, (c) => Object.assign(c, fields)); closeSheet(); }
      else { const c = { id: "c_" + rid(), ...fields, createdAt: today(), equipment: [], visits: [], followups: [], plan: { active: false } }; save(c); closeSheet(); go("c/" + c.id); }
      return;
    }
    if (kind === "eq") {
      const e = { id: m.e ? m.e.id : rid(), type: d.type, brand: d.brand, model: d.model, serial: d.serial, installYear: d.installYear ? Number(d.installYear) : "", filterSize: d.filterSize, refrigerant: d.refrigerant, warrantyEnd: d.warrantyEnd, location: d.location, notes: (d.notes || "").trim() };
      edit(m.cid, (c) => { c.equipment = c.equipment || []; const i = c.equipment.findIndex((x) => x.id === e.id); if (i >= 0) c.equipment[i] = e; else c.equipment.push(e); });
      closeSheet(); return;
    }
    if (kind === "visit") {
      const date = validDate(d.date) ? d.date : today();
      if (m.v) { edit(m.cid, (c) => { const v = c.visits.find((x) => x.id === m.v.id); Object.assign(v, { date, type: d.type, summary: d.summary, notes: (d.notes || "").trim(), amount: d.amount ? Number(d.amount) : 0 }); }); closeSheet(); return; }
      edit(m.cid, (c) => {
        c.visits = c.visits || []; c.followups = c.followups || [];
        c.visits.push({ id: rid(), date, type: d.type, summary: d.summary, notes: (d.notes || "").trim(), amount: d.amount ? Number(d.amount) : 0 });
        if (m.appt) c.appointments = (c.appointments || []).filter((x) => x.id !== m.appt.id);
        if (d.type === "Maintenance" && !(c.plan && c.plan.active)) delete c.nextTuneUp;
        if (d.review) c.followups.push({ id: rid(), kind: "review", note: "Ask for a review", due: addDays(date, 2), done: false });
        if (d.checkin) c.followups.push({ id: rid(), kind: "checkin", note: `Check in after the ${d.type === "Maintenance" ? "tune-up" : d.type.toLowerCase()}`, due: addDays(date, 7), done: false });
        if (d.quote) c.followups.push({ id: rid(), kind: "quote", note: "Follow up on the quote", due: addDays(date, 3), done: false });
        if (d.advance && c.plan && c.plan.active) c.plan.nextDue = addMonths(date, Number(c.plan.interval) || 6);
        if (d.type === "Maintenance") delete c.maintSnooze;
        c.lastContact = date;
      });
      closeSheet(); toast("Job saved"); return;
    }
    if (kind === "camp-address") {
      const settings2 = { ...(S.org.settings || {}), mailingAddress: d.addr.trim() };
      await S.be.updateOrg(S.org.id, { settings: settings2 }); S.org.settings = settings2; toast("Address saved"); render(true); return;
    }
    if (kind === "admin-trial") {
      await S.be.adminSetTrial(m.orgId, new Date(d.date + "T23:59:00").toISOString()); closeSheet(); toast(`Trial runs until ${fmt(d.date)}`); await loadAdmin(); return;
    }
    if (kind === "admin-pricing") {
      const r2 = await S.be.adminSetPricing(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Number(v)])));
      if (r2 && r2.pricing) S.pricing = r2.pricing; else S.pricing = await S.be.pricing();
      toast("Pricing saved"); render(); return;
    }
    if (kind === "platform-email") {
      await S.be.setPlatformEmail(d.address.trim(), (d.password || "").trim()); S.platformEmail = d.address.trim().toLowerCase() || null; toast(d.address ? "Saved" : "Platform email removed"); render(); return;
    }
    if (kind === "planpick") {
      const p = plans().find((x) => x.id === d.plan); if (!p) return;
      const was = byId(m.cid).plan; joinPlan(m.cid, p, d.date); closeSheet();
      toast(was && was.active ? `Now on the ${p.name}` : `Signed up for the ${p.name}. First tune-up ${fmt(d.date)}.`); return;
    }
    if (kind === "due") {
      if (!validDate(d.date)) return;
      edit(m.cid, (c) => { if (c.plan && c.plan.active) c.plan.nextDue = d.date; else c.nextTuneUp = d.date; delete c.maintSnooze; });
      closeSheet(); toast(`Next tune-up set for ${fmt(d.date)}`); return;
    }
    if (kind === "appt") {
      const cid = m.cid || d.cid; if (!cid || !validDate(d.date)) { toast("Pick a customer and a date."); return; }
      const appt = { id: m.a ? m.a.id : rid(), date: d.date, time: d.time || "", minutes: Number(d.minutes) || 60, type: d.type || "Maintenance", note: (d.note || "").trim() };
      edit(cid, (c) => { c.appointments = (c.appointments || []).filter((x) => x.id !== appt.id); c.appointments.push(appt); });
      closeSheet(); S.calDay = appt.date; S.calMonth = appt.date.slice(0, 7);
      toast(`${m.a ? "Updated" : "Booked"}: ${fmtLong(appt.date)}${appt.time ? " at " + fmtTime(appt.time) : ""}`); return;
    }
    if (kind === "fu") {
      edit(m.cid, (c) => (c.followups = c.followups || []).push({ id: rid(), kind: "custom", note: d.note.trim(), due: validDate(d.due) ? d.due : addDays(today(), 3), done: false }));
      closeSheet(); toast("To-do added"); return;
    }
    if (kind === "consent") {
      if (!d.agree) return;
      if (!d.email && !d.sms) { toast("Pick email, text, or both."); return; }
      edit(m.cid, (c) => { c.autoNotify = { on: true, email: !!d.email, sms: !!d.sms, consentDate: today(), consentBy: S.me ? S.me.email : "" }; delete c.emailOptOut; });
      closeSheet(); toast("Automatic reminders on"); return;
    }
    if (kind === "company") {
      const s = { ...settings(), ownerName: d.ownerName, currency: d.currency, replaceAge: Number(d.replaceAge) || 15, avgReplacement: Number(d.avgReplacement) || 0 };
      await saveOrg({ name: d.name.trim(), phone: d.phone, email: d.email, website: d.website, review_link: d.review_link, settings: s }); toast("Saved"); return;
    }
    if (kind === "addmember") {
      const orgId = d.org || m.orgId;
      const r = await S.be.addMember(orgId, d.email.trim(), d.role || "tech");
      const orgName = m.orgName || (S.admin && S.admin.orgs.find((o) => o.id === orgId)?.name) || S.org.name;
      if (r.status === "invited") {
        let emailed = false;
        if (!DEMO && (emailReady() || orgId === (S.org && S.org.id))) { try { const x = await S.be.sendInvite(orgId, r.token); emailed = !!(x && x.ok); } catch {} }
        openSheet({ type: "invite-link", email: d.email.trim().toLowerCase(), link: inviteLink(r.token), orgName, emailed });
      }
      else { closeSheet(); toast(`${d.email} added to ${orgName}`); S.be.syncSeats(orgId); }
      if (S.route.startsWith("admin")) loadAdmin(); else loadTeam();
      return;
    }
    if (kind === "admin-neworg") {
      await S.be.adminCreateOrg(d.name.trim(), d.owner.trim()); closeSheet(); toast("Company created"); loadAdmin(); return;
    }
    if (kind === "sms") {
      if (!d.key.trim()) { toast("Paste the API key from textbee."); return; }
      await S.be.setSms(S.org.id, d.key.trim(), d.device.trim()); S.integ = { ...(S.integ || {}), sms: true }; closeSheet(); render(); toast("Texts are set up"); return;
    }
    if (kind === "plan") {
      const fields = { name: d.name.trim(), price: Number(d.price) || 0, interval: Number(d.interval) || 6 };
      if (!fields.name) return;
      if (m.p) {
        await savePlans(plans().map((x) => (x.id === m.p.id ? { ...x, ...fields } : x)));
        if (d.applyAll) for (const c of planMembers(m.p)) edit(c.id, (x) => { x.plan = { ...x.plan, planId: m.p.id, ...fields }; });
        closeSheet(); toast("Plan saved");
      } else { await savePlans([...plans(), { id: "p_" + rid(), ...fields }]); closeSheet(); toast("Plan added"); }
      return;
    }
    if (kind === "gmail") {
      await S.be.setGmail(S.org.id, d.address.trim(), (d.password || "").trim());
      S.integ = { ...(S.integ || {}), gmail: d.address.trim().toLowerCase() };
      openSheet({ type: "gmail" }); render(true);
      toast("Gmail connected. Sending a test email…");
      try { const r = await S.be.testEmail(S.org.id); toast(r.ok ? `It works. A test email went to ${S.me.email}.` : r.detail); } catch (e) { toast(e.message); }
      return;
    }
    if (kind === "account") { await S.be.updateMyName(S.me.id, d.name.trim()); S.me.name = d.name.trim(); LS.set("inf_me", S.me); toast("Saved"); render(); return; }
    if (kind === "password") { await S.be.setPassword(d.password); f.reset(); toast("Password changed"); return; }
  } catch (e) {
    if (kind === "auth") { S.authMsg = e.message; const el = $("#authErr"); if (el) el.textContent = e.message; else render(); }
    else toast(e.message);
  } finally { if (btn && btn.isConnected) btn.disabled = false; }
});

async function saveOrg(patch) {
  const updated = await S.be.updateOrg(S.org.id, patch);
  S.org = { ...S.org, ...updated, role: S.org.role };
  S.orgs = S.orgs.map((o) => (o.id === S.org.id ? S.org : o)); LS.set("inf_orgs", S.orgs);
  applyBrand(S.org); render();
}

async function wizardNext() {
  const w = S.wizard;
  if (w.step === 0 && !String(w.d.name || "").trim()) { toast("Add your company name."); return; }
  if (w.step < 2) { w.step++; render(); window.scrollTo(0, 0); return; }
  const kinds = [...document.querySelectorAll("[id^='w-k-']")].filter((x) => x.checked).map((x) => x.dataset.kind);
  const d = w.d;
  await busy(async () => {
    const st = { ...d.settings, autoKinds: kinds };
    if (!Array.isArray(st.plans)) st.plans = [{ id: "p_" + rid(), name: st.planName || "Comfort Plan", price: Number(st.planPrice) || 0, interval: Number(st.planInterval) || 6 }];
    else if (st.plans[0]) st.plans[0] = { ...st.plans[0], name: st.planName, price: Number(st.planPrice) || 0, interval: Number(st.planInterval) || 6 };
    await saveOrg({ name: d.name.trim(), brand_color: d.brand_color, logo: d.logo, phone: d.phone, email: d.email, website: d.website, review_link: d.review_link, settings: st, onboarded: true });
    S.wizard = null; toast(`${S.org.name} is all set`);
    location.hash = "today"; await openOrg(S.org);
  });
}

/* ================================================================ notifications */
const b64ToBytes = (b64) => { const s = b64.replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(s + "===".slice((s.length + 3) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
async function checkPush() {
  if (DEMO || !("serviceWorker" in navigator) || !("PushManager" in window) || Notification.permission !== "granted") { S.pushOn = false; return; }
  try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); S.pushOn = !!sub && LS.get("inf_push_" + S.org.id) === sub.endpoint; } catch { S.pushOn = false; }
  render(true);
}
async function enablePush() {
  if (DEMO) { toast("Notifications work in the real app, not the demo."); render(); return; }
  if (isIOS() && !isStandalone()) { toast("First add the app to your home screen: Share → Add to Home Screen."); render(); return; }
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) { toast("This browser can't show notifications."); render(); return; }
  await busy(async () => {
    const st = S.status || (S.status = await S.be.status());
    if (!st.vapidPublicKey) throw new Error("Notifications aren't set up on the server yet.");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("Notifications are blocked. Allow them for this app in your phone's settings.");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(st.vapidPublicKey) });
    await S.be.savePush(S.org.id, S.me.id, sub.toJSON());
    LS.set("inf_push_" + S.org.id, sub.endpoint); S.pushOn = true; toast("Notifications are on");
  });
  render();
}
async function disablePush() {
  await busy(async () => {
    const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription();
    if (sub) await S.be.removePush(S.org.id, sub.endpoint);
    LS.del("inf_push_" + S.org.id); S.pushOn = false; toast("Notifications are off for this company");
  });
  render();
}

/* ================================================================ export */
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function exportCSV(name, head, rows) {
  const cell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  download(name, "﻿" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n"), "text/csv");
}

boot();
