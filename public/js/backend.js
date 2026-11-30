// Data layer. `supabaseBackend` talks to the real database; `demoBackend` keeps everything in memory
// (open the app with ?demo to try it without an account).
import { rid, clone, today, addDays, addMonths, thisYear, DEFAULT_SETTINGS } from "./util.js";

const CFG = window.APP_CONFIG || {};

function friendly(e) {
  const m = String((e && (e.message || e.error_description || e.msg)) || e || "Something went wrong");
  if (/Invalid login credentials/i.test(m)) return "That email and password don't match.";
  if (/Email not confirmed/i.test(m)) return "Please confirm your email first. Check your inbox for the link.";
  if (/User already registered/i.test(m)) return "There's already an account with that email. Try signing in.";
  if (/Password should be/i.test(m)) return "Use a password with at least 8 characters.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "You're offline. Try again when you have signal.";
  if (/rate limit/i.test(m)) return "Too many emails sent just now. Wait a minute and try again.";
  return m;
}
export class AppError extends Error { constructor(e, extra = {}) { super(friendly(e)); Object.assign(this, extra); } }

async function worker(path, body, token) {
  if (!CFG.workerUrl) throw new AppError("The reminder service isn't set up yet.");
  const res = await fetch(CFG.workerUrl.replace(/\/$/, "") + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(data.error || data.detail || `Request failed (${res.status})`);
  return data;
}

/* ================================================================ Supabase */
export function supabaseBackend() {
  const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" },
  });
  const must = ({ data, error }) => { if (error) throw new AppError(error); return data; };
  const token = async () => (await sb.auth.getSession()).data.session?.access_token;

  return {
    demo: false,
    onAuth: (cb) => sb.auth.onAuthStateChange((event, session) => cb(event, session)),
    session: async () => (await sb.auth.getSession()).data.session,
    signIn: async (email, password) => must(await sb.auth.signInWithPassword({ email, password })),
    signUp: async (email, password, full_name) =>
      must(await sb.auth.signUp({ email, password, options: { data: { full_name }, emailRedirectTo: location.origin + "/" } })),
    signOut: async () => { await sb.auth.signOut(); },
    resetPassword: async (email) => must(await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + "/?reset=1" })),
    setPassword: async (password) => must(await sb.auth.updateUser({ password })),

    me: async (user) => {
      const [profile, admin] = await Promise.all([
        sb.from("profiles").select("*").eq("id", user.id).maybeSingle().then(must),
        sb.rpc("is_platform_admin").then(must),
      ]);
      return { id: user.id, email: user.email, name: profile?.full_name || user.user_metadata?.full_name || "", isAdmin: !!admin, termsVersion: profile?.terms_version || null };
    },
    updateMyName: async (id, full_name) => must(await sb.from("profiles").update({ full_name }).eq("id", id)),
    claimInvites: async () => must(await sb.rpc("claim_invites")),
    acceptInvite: async (t) => must(await sb.rpc("accept_invite", { p_token: t })),

    myOrgs: async (userId) => must(await sb.from("memberships").select("role, organizations(*)").eq("user_id", userId))
      .map((m) => ({ ...m.organizations, role: m.role })).filter((o) => o.id).sort((a, b) => a.name.localeCompare(b.name)),
    org: async (id) => must(await sb.from("organizations").select("*").eq("id", id).maybeSingle()),
    createOrg: async (name) => must(await sb.rpc("create_organization", { p_name: name })),
    updateOrg: async (id, patch) => must(await sb.from("organizations").update(patch).eq("id", id).select().single()),

    customers: async (orgId) => must(await sb.from("customers").select("id, data, updated_at").eq("org_id", orgId))
      .map((r) => ({ ...r.data, id: r.id, _v: r.updated_at })),
    /** Saves one customer. If it changed elsewhere since we loaded it, returns {conflict:true}. */
    saveCustomer: async (orgId, c) => {
      const { id, _v, ...data } = c; const now = new Date().toISOString();
      if (_v) {
        const rows = must(await sb.from("customers").update({ data, updated_at: now }).eq("org_id", orgId).eq("id", id).eq("updated_at", _v).select("updated_at"));
        if (!rows.length) return { conflict: true };
        return { _v: rows[0].updated_at };
      }
      const row = must(await sb.from("customers").insert({ org_id: orgId, id, data, updated_at: now }).select("updated_at").single());
      return { _v: row.updated_at };
    },
    deleteCustomer: async (orgId, id) => must(await sb.from("customers").delete().eq("org_id", orgId).eq("id", id)),
    /** Adds many new customers at once (imports), 200 per request. Returns each one's version. */
    importCustomers: async (orgId, list, onProgress) => {
      const out = [];
      for (let i = 0; i < list.length; i += 200) {
        const now = new Date().toISOString();
        const rows = list.slice(i, i + 200).map(({ id, _v, ...data }) => ({ org_id: orgId, id, data, updated_at: now }));
        out.push(...must(await sb.from("customers").insert(rows).select("id, updated_at")));
        if (onProgress) onProgress(Math.min(list.length, i + 200), list.length);
      }
      return Object.fromEntries(out.map((r) => [r.id, r.updated_at]));
    },
    deleteCustomers: async (orgId, ids) => { for (let i = 0; i < ids.length; i += 200) must(await sb.from("customers").delete().eq("org_id", orgId).in("id", ids.slice(i, i + 200))); },
    log: async (orgId, customerId) => must(await sb.from("notify_log").select("kind, channel, status, detail, created_at").eq("org_id", orgId).eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20)),

    team: async (orgId) => must(await sb.rpc("org_team", { p_org: orgId })),
    addMember: async (orgId, email, role) => must(await sb.rpc("add_member", { p_org: orgId, p_email: email, p_role: role })),
    setRole: async (orgId, userId, role) => must(await sb.from("memberships").update({ role }).eq("org_id", orgId).eq("user_id", userId)),
    removeMember: async (orgId, userId) => must(await sb.from("memberships").delete().eq("org_id", orgId).eq("user_id", userId)),
    cancelInvite: async (orgId, email) => must(await sb.from("invites").delete().eq("org_id", orgId).eq("email", email)),

    integrations: async (orgId) => must(await sb.rpc("org_integration_status", { p_org: orgId })) || { sms: false, gmail: null },
    setSms: async (orgId, key, device) => must(await sb.rpc("set_sms_integration", { p_org: orgId, p_key: key || "", p_device: device || "" })),
    setGmail: async (orgId, address, password) => must(await sb.rpc("set_gmail_integration", { p_org: orgId, p_address: address || "", p_password: password || "" })),
    testEmail: async (orgId) => worker("/email/test", { orgId }, await token()),
    acceptTerms: async (version) => must(await sb.rpc("accept_terms", { p_version: version })),
    billingStatus: async (orgId) => must(await sb.rpc("org_billing_status", { p_org: orgId })),
    checkout: async (orgId, interval) => worker("/billing/checkout", { orgId, interval }, await token()),
    billingPortal: async (orgId) => worker("/billing/portal", { orgId }, await token()),
    qbStatus: async (orgId) => must(await sb.rpc("qb_status", { p_org: orgId })),
    campaigns: async (orgId) => must(await sb.from("campaigns").select("*").eq("org_id", orgId).order("created_at", { ascending: false }).limit(100)),
    campaignMessages: async (id) => must(await sb.from("campaign_messages").select("*").eq("campaign_id", id).order("id").limit(5000)),
    createCampaign: async (orgId, c) => must(await sb.rpc("create_campaign", { p_org: orgId, p_name: c.name, p_subject: c.subject, p_body: c.body, p_audience: c.audience, p_recipients: c.recipients, p_scheduled_at: c.scheduledAt })),
    cancelCampaign: async (id) => must(await sb.rpc("cancel_campaign", { p_id: id })),
    startCampaign: async (orgId, campaignId) => worker("/campaign/start", { orgId, campaignId }, await token()),
    testCampaign: async (orgId, c) => worker("/campaign/test", { orgId, ...c }, await token()),
    qbConnect: async (orgId) => worker("/qb/connect", { orgId }, await token()),
    qbSync: async (orgId, full) => worker("/qb/sync", { orgId, full: !!full }, await token()),
    qbDisconnect: async (orgId) => worker("/qb/disconnect", { orgId }, await token()),
    switchInterval: async (orgId, interval) => worker("/billing/switch", { orgId, interval }, await token()),
    syncSeats: async (orgId) => worker("/billing/seats", { orgId }, await token()).catch(() => null),
    pricing: async () => must(await sb.rpc("pricing")),
    adminSetComp: async (orgId, free) => must(await sb.rpc("admin_set_comp", { p_org: orgId, p_free: free })),
    adminSetDisabled: async (orgId, off) => must(await sb.rpc("admin_set_disabled", { p_org: orgId, p_disabled: off })),
    adminSetTrial: async (orgId, ends) => must(await sb.rpc("admin_set_trial", { p_org: orgId, p_ends: ends })),
    adminSetPricing: async (p) => worker("/admin/pricing", p, await token()),
    adminUser: async (userId, action) => worker("/admin/user", { userId, action }, await token()),
    platformEmail: async () => must(await sb.rpc("platform_email_status")),
    setPlatformEmail: async (address, password) => must(await sb.rpc("set_platform_gmail", { p_address: address, p_password: password })),
    testPlatformEmail: async () => worker("/admin/test-email", {}, await token()),
    rotateCalendar: async (orgId) => must(await sb.rpc("rotate_calendar_token", { p_org: orgId })),
    sendEmail: async (orgId, customerId, to, subject, body) => worker("/email/send", { orgId, customerId, to, subject, body }, await token()),

    savePush: async (orgId, userId, sub) => must(await sb.from("push_subs").upsert({ endpoint: sub.endpoint, org_id: orgId, user_id: userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth })),
    removePush: async (orgId, endpoint) => must(await sb.from("push_subs").delete().eq("org_id", orgId).eq("endpoint", endpoint)),
    status: () => worker("/status"),
    testPush: async (orgId) => worker("/push/test", { orgId }, await token()),
    runReminders: async (orgId, dry) => worker("/run", { orgId, dry }, await token()),
    sendInvite: async (orgId, inviteToken) => worker("/invite", { orgId, token: inviteToken, origin: location.origin }, await token()),

    adminOrgs: async () => must(await sb.rpc("admin_list_orgs")),
    adminUsers: async () => must(await sb.rpc("admin_list_users")),
    adminInvites: async () => must(await sb.rpc("admin_list_invites")),
    touchSeen: async (orgId) => { await sb.rpc("touch_seen", { p_org: orgId || null }); },
    adminCreateOrg: async (name, ownerEmail) => must(await sb.rpc("admin_create_org", { p_name: name, p_owner_email: ownerEmail || null })),
    deleteOrg: async (id) => must(await sb.from("organizations").delete().eq("id", id)),
  };
}

/* ================================================================ Demo (in memory) */
export function demoExamples() {
  const t = today(), y = thisYear(), d = (n) => addDays(t, n), mo = (n) => addMonths(t, n);
  const V = (date, type, summary, amount) => ({ id: rid(), date, type, summary, amount });
  const E = (type, brand, model, installYear, filterSize = "", refrigerant = "", warrantyEnd = "", location = "") => ({ id: rid(), type, brand, model, serial: "", installYear, filterSize, refrigerant, warrantyEnd, location });
  return [
    { id: "c_ex1", name: "Linda Marchetti", phone: "705-555-0142", email: "linda.m@example.com", address: "48 Ross St, Barrie, ON", source: "Referral", access: "Side door. Friendly lab named Moose.", notes: "Prefers texts after 4pm.",
      equipment: [E("Furnace", "Lennox", "EL296V", y - 17, "16x25x1", "", "", "Basement"), E("Air conditioner", "Lennox", "13ACX", y - 17, "", "R-22", "", "Side yard")],
      visits: [V(d(-380), "Maintenance", "Fall tune-up. Noted rust on burners.", 159), V(d(-75), "Repair", "Replaced igniter, cleaned flame sensor.", 285), V(d(-20), "Repair", "Inducer motor noisy. Quoted a new furnace.", 120)],
      followups: [{ id: "f1", kind: "quote", note: "Follow up on furnace + AC quote", due: d(-2), done: false }], plan: { active: false }, autoNotify: { on: true, email: true, sms: true, consentDate: d(-380) },
      appointments: [{ id: "a_ex2", date: d(0), time: "13:30", minutes: 120, type: "Estimate", note: "Replacement quote walkthrough" }] },
    { id: "c_ex2", name: "Raj Patel", phone: "705-555-0177", email: "raj@example.com", address: "12 Cundles Rd E, Barrie, ON", source: "Google",
      equipment: [E("Heat pump", "Mitsubishi", "Zuba", y - 3, "20x20x1", "R-410A", mo(30), "Backyard"), E("Furnace", "Carrier", "59SC5", y - 3, "20x20x1", "", mo(70), "Basement")],
      visits: [V(d(-178), "Maintenance", "Spring tune-up, coil cleaned.", 0)], followups: [],
      plan: { active: true, startDate: d(-500), price: 199, interval: 6, nextDue: d(4) }, autoNotify: { on: true, email: true, sms: false, consentDate: d(-500) },
      appointments: [{ id: "a_ex1", date: d(3), time: "09:00", minutes: 90, type: "Maintenance", note: "Bring 20x20x1 filters" }] },
    { id: "c_ex3", name: "Sophie Tremblay", phone: "705-555-0119", email: "sophie.t@example.com", address: "301 Big Bay Point Rd, Innisfil, ON", source: "Facebook", access: "Lockbox on back door", notes: "Cottage. Only there on weekends.",
      equipment: [E("Ductless mini-split", "Fujitsu", "Halcyon", y, "", "R-454B", d(85), "Living room")],
      visits: [V(d(-3), "Install", "Installed 12k mini-split.", 4850)],
      followups: [{ id: "f2", kind: "review", note: "Ask for a Google review", due: d(-1), done: false }, { id: "f3", kind: "checkin", note: "Check in after the install", due: d(4), done: false }], plan: { active: false } },
    { id: "c_ex4", name: "Dave & Karen Holloway", phone: "705-555-0163", address: "77 Mapleton Ave, Barrie, ON", source: "Repeat customer",
      equipment: [E("Furnace", "Goodman", "GMVC96", y - 12, "16x25x4", "", "", "Basement"), E("Humidifier", "Aprilaire", "600", y - 6, "", "", "", "On furnace")],
      visits: [V(d(-410), "Maintenance", "Tune-up. Replaced humidifier pad.", 189), V(d(-200), "Repair", "Pressure switch.", 240), V(d(-95), "Repair", "Blocked condensate line.", 165)], followups: [], plan: { active: false } },
    { id: "c_ex5", name: "Grace Okafor", phone: "705-555-0108", email: "grace.o@example.com", address: "5 Kempenfelt Dr, Barrie, ON", source: "Google",
      equipment: [E("Boiler", "Viessmann", "Vitodens 100", y - 8, "", "", "", "Mechanical room")], visits: [V(d(-640), "Maintenance", "Annual boiler service.", 225)], followups: [], plan: { active: false } },
    { id: "c_ex6", name: "Tom Becker", phone: "705-555-0185", address: "220 Bayfield St, Barrie, ON", source: "Yard sign",
      equipment: [E("Furnace", "Trane", "S9V2", y - 1, "16x25x1", "", mo(110), "Basement"), E("Air conditioner", "Trane", "XR14", y - 1, "", "R-410A", mo(110), "Backyard")],
      visits: [V(d(-365), "Install", "Furnace + AC install.", 11800), V(d(-185), "Maintenance", "First tune-up, included with install.", 0)], followups: [],
      plan: { active: true, startDate: d(-365), price: 199, interval: 6, nextDue: d(-3) } },
  ].map((c) => ({ ...c, example: true, createdAt: d(-400), _v: "demo" }));
}

export function demoBackend() {
  const me = { id: "u_demo", email: "jayden@greenleafmech.com", name: "Jayden", isAdmin: true };
  const orgs = [
    { id: "o_green", name: "Greenleaf Mechanical", brand_color: "#1d6b3f", logo: null, phone: "(905) 724-0636", email: "jayden@greenleafmech.com", website: "greenleafmech.com", review_link: "", settings: { ...DEFAULT_SETTINGS, ownerName: "Jayden" }, onboarded: new URLSearchParams(location.search).has("onboard") ? false : true, role: "admin" },
    { id: "o_north", name: "Northern Air Ltd", brand_color: "#0f5e8c", logo: null, phone: "(705) 555-0100", email: "", website: "", review_link: "", settings: { ...DEFAULT_SETTINGS }, onboarded: true, role: "viewer" },
  ];
  const data = { o_green: demoExamples(), o_north: [] };
  const team = { o_green: [{ user_id: "u_demo", email: me.email, full_name: "Jayden", role: "admin", pending: false }, { user_id: "u_t1", email: "mike@greenleafmech.com", full_name: "Mike", role: "tech", pending: false }, { user_id: "u_v1", email: "office@greenleafmech.com", full_name: "Sam (office)", role: "viewer", pending: false }, { user_id: null, email: "apprentice@example.com", full_name: "", role: "tech", pending: true, token: "demo123" }], o_north: [] };
  const sleep = (ms = 120) => new Promise((r) => setTimeout(r, ms));
  let qbDemo = null; const camps = [], campMsgs = {};
  let session = { user: { id: me.id, email: me.email } };
  const integ = { gmail: null };
  const pricing = { currency: "cad", base_month: 1900, base_year: 19000, seat_month: 500, seat_year: 5000, included_users: 3, trial_days: 30, grace_days: 14 };
  const bill = { o_green: { state: new URLSearchParams(location.search).get("billing") || "trial", status: "trialing", trial_ends_at: new Date(Date.now() + 5 * 86400000).toISOString(), subscribed: false, members: 3, comp: false },
                 o_north: { state: "active", status: "active", interval: "year", current_period_end: new Date(Date.now() + 120 * 86400000).toISOString(), subscribed: true, members: 1 } };
  if (bill.o_green.state === "grace") Object.assign(bill.o_green, { status: "past_due", grace_ends_at: new Date(Date.now() + 9 * 86400000).toISOString(), subscribed: true, interval: "month" });
  if (bill.o_green.state === "locked") Object.assign(bill.o_green, { trial_ends_at: new Date(Date.now() - 2 * 86400000).toISOString() });
  return {
    demo: true,
    onAuth: () => ({ data: { subscription: { unsubscribe() {} } } }),
    session: async () => session,
    signIn: async () => { session = { user: { id: me.id, email: me.email } }; return session; },
    signUp: async () => ({ session }), signOut: async () => { session = null; }, resetPassword: async () => {}, setPassword: async () => {},
    me: async () => clone(me), updateMyName: async (id, n) => { me.name = n; }, claimInvites: async () => 0, acceptInvite: async () => "o_green",
    myOrgs: async () => clone(orgs), org: async (id) => clone(orgs.find((o) => o.id === id)),
    createOrg: async (name) => { const o = { id: "o_" + rid(), name, brand_color: "#1d6b3f", logo: null, phone: "", email: "", website: "", review_link: "", settings: { ...DEFAULT_SETTINGS }, onboarded: false, role: "admin" }; orgs.push(o); data[o.id] = []; team[o.id] = [{ user_id: me.id, email: me.email, full_name: me.name, role: "admin", pending: false }]; return o.id; },
    updateOrg: async (id, patch) => { const o = orgs.find((x) => x.id === id); Object.assign(o, patch); return clone(o); },
    customers: async (orgId) => { await sleep(); return clone(data[orgId] || []); },
    saveCustomer: async (orgId, c) => { const list = data[orgId]; const i = list.findIndex((x) => x.id === c.id); const v = new Date().toISOString(); const row = { ...clone(c), _v: v }; if (i >= 0) list[i] = row; else list.push(row); return { _v: v }; },
    deleteCustomer: async (orgId, id) => { data[orgId] = data[orgId].filter((c) => c.id !== id); },
    importCustomers: async (orgId, list, onProgress) => { const v = new Date().toISOString(); for (const c of list) data[orgId].push({ ...clone(c), _v: v }); if (onProgress) onProgress(list.length, list.length); return Object.fromEntries(list.map((c) => [c.id, v])); },
    deleteCustomers: async (orgId, ids) => { const set = new Set(ids); data[orgId] = data[orgId].filter((c) => !set.has(c.id)); },
    log: async () => [{ kind: "maint", channel: "email", status: "sent", detail: "Time for your tune-up", created_at: new Date(Date.now() - 86400000 * 30).toISOString() }],
    team: async (orgId) => clone(team[orgId] || []),
    addMember: async (orgId, email, role) => { team[orgId].push({ user_id: null, email, full_name: "", role, pending: true, token: rid() }); return { status: "invited", token: "demo" }; },
    setRole: async (orgId, uid, role) => { const m = team[orgId].find((x) => x.user_id === uid); if (m) m.role = role; },
    removeMember: async (orgId, uid) => { team[orgId] = team[orgId].filter((x) => x.user_id !== uid); },
    cancelInvite: async (orgId, email) => { team[orgId] = team[orgId].filter((x) => !(x.pending && x.email === email)); },
    integrations: async () => ({ sms: false, gmail: integ.gmail }), setSms: async () => {},
    setGmail: async (o, address) => { integ.gmail = address || null; }, testEmail: async () => ({ ok: true }), sendEmail: async () => ({ ok: true }), rotateCalendar: async () => "demo1111111111111111111111111111demo",
    acceptTerms: async () => {}, billingStatus: async (orgId) => ({ ...(bill[orgId] || bill.o_north), pricing }),
    campaigns: async () => clone(camps), campaignMessages: async (id) => clone(campMsgs[id] || []),
    createCampaign: async (orgId, c) => {
      const id = "k_" + Math.random().toString(36).slice(2, 8), now = new Date().toISOString();
      camps.unshift({ id, org_id: orgId, name: c.name, subject: c.subject, body: c.body, audience: c.audience, status: "scheduled", scheduled_at: c.scheduledAt || now, created_at: now, total: c.recipients.length, sent: 0, failed: 0, skipped: 0 });
      campMsgs[id] = c.recipients.map((x, i) => ({ id: i + 1, customer_id: x.customer_id, email: x.email.toLowerCase(), name: x.name, status: "queued" }));
      return id;
    },
    cancelCampaign: async (id) => { const c = camps.find((x) => x.id === id); c.status = "cancelled"; c.finished_at = new Date().toISOString(); for (const m of campMsgs[id]) if (m.status === "queued") { m.status = "skipped"; m.error = "Cancelled"; } c.skipped = campMsgs[id].filter((m) => m.status === "skipped").length; },
    // The demo "sends" a couple every few seconds so the progress screen can be seen moving.
    startCampaign: async (orgId, id) => {
      const tick = () => { const c = camps.find((x) => x.id === id); if (!c || !["scheduled", "sending"].includes(c.status)) return;
        c.status = "sending"; for (const m of campMsgs[id].filter((x) => x.status === "queued").slice(0, 2)) { m.status = "sent"; m.sent_at = new Date().toISOString(); }
        c.sent = campMsgs[id].filter((m) => m.status === "sent").length;
        if (!campMsgs[id].some((m) => m.status === "queued")) { c.status = "sent"; c.finished_at = new Date().toISOString(); } else setTimeout(tick, 2500); };
      setTimeout(tick, 800); return { ok: true };
    },
    testCampaign: async () => ({ ok: true }),
    qbStatus: async () => qbDemo, qbConnect: async () => { qbDemo = { company_name: "Greenleaf Mechanical (sandbox)", environment: "sandbox", status: "connected", connected_at: new Date().toISOString(), last_sync_at: new Date(Date.now() - 4 * 60000).toISOString(), last_result: { added: 2, updated: 1, flagged: 0, jobsAdded: 5, jobsUpdated: 0, jobsFlagged: 0 }, changes: [{ at: new Date(Date.now() - 4 * 60000).toISOString(), kind: "updated", name: "Linda Marchetti", fields: ["phone"] }, { at: new Date(Date.now() - 4 * 60000).toISOString(), kind: "added", name: "Thomas Nguyen" }] };
      const gone = data.o_green[data.o_green.length - 1]; if (gone) { gone.qbDeleted = new Date().toISOString().slice(0, 10); qbDemo.changes.unshift({ at: new Date().toISOString(), kind: "flagged", name: gone.name }); }
      return { url: "" }; },
    qbSync: async () => { await new Promise((r) => setTimeout(r, 600)); if (qbDemo) qbDemo.last_sync_at = new Date().toISOString(); return { added: 0 }; }, qbDisconnect: async () => { qbDemo = null; },
    checkout: async () => ({ url: "#settings/billing" }), billingPortal: async () => ({ url: "#settings/billing" }), switchInterval: async () => ({ ok: true }), syncSeats: async () => null,
    pricing: async () => pricing, adminSetComp: async (id, f) => { bill[id] = { ...(bill[id] || {}), comp: f, state: f ? "free" : "trial" }; },
    adminSetDisabled: async (id, off) => { const o = orgs.find((x) => x.id === id); o.disabled = off; }, adminSetTrial: async (id, ends) => { bill[id] = { ...(bill[id] || {}), state: "trial", trial_ends_at: ends }; },
    adminSetPricing: async (p) => { Object.assign(pricing, Object.fromEntries(Object.entries(p).map(([k, v]) => [k, /month|year/.test(k) ? Math.round(v * 100) : Number(v)]))); return { ok: true }; },
    adminUser: async () => ({ ok: true }), platformEmail: async () => integ.platform || null, setPlatformEmail: async (a) => { integ.platform = a || null; }, testPlatformEmail: async () => ({ ok: true }),
    savePush: async () => {}, removePush: async () => {},
    status: async () => ({ vapidPublicKey: "", channels: { email: true, push: false } }),
    testPush: async () => ({ sent: 0, devices: 0 }),
    runReminders: async () => ({ sent: [{ customer: "Raj Patel", kind: "maint", channel: "email", preview: true }], failed: [], skipped: [], digest: { text: "2 follow-ups to do · 2 tune-ups to book" } }),
    adminOrgs: async () => orgs.map((o) => ({ id: o.id, name: o.name, brand_color: o.brand_color, onboarded: o.onboarded, created_at: new Date().toISOString(),
      disabled: !!o.disabled, state: o.disabled ? "disabled" : (bill[o.id] || {}).state || "trial", comp: !!(bill[o.id] || {}).comp, status: (bill[o.id] || {}).status || "trialing",
      trial_ends_at: (bill[o.id] || {}).trial_ends_at || null, plan_interval: (bill[o.id] || {}).interval || null, current_period_end: (bill[o.id] || {}).current_period_end || null,
      cancel_at_period_end: false, past_due_since: null, last_active: new Date(Date.now() - (o.id === "o_green" ? 360000 : 9 * 86400000)).toISOString(), stripe_customer_id: o.id === "o_north" ? "cus_demo" : null, seats: 0, members: (team[o.id] || []).filter((m) => !m.pending).length, pending_invites: (team[o.id] || []).filter((m) => m.pending).length, customers: (data[o.id] || []).length })),
    adminUsers: async () => {
      const ago = (d, h = 0) => new Date(Date.now() - d * 86400000 - h * 3600000).toISOString();
      return [
        { id: me.id, email: me.email, full_name: me.name, created_at: ago(40), is_admin: true, suspended: false, last_sign_in_at: ago(3), last_seen_at: ago(0, 0.1), email_confirmed_at: ago(40), terms_accepted_at: ago(1),
          orgs: orgs.map((o) => ({ org_id: o.id, name: o.name, role: o.role, joined: ago(30), last_seen: o.id === "o_green" ? ago(0, 0.1) : ago(9) })) },
        { id: "u_t1", email: "mike@greenleafmech.com", full_name: "Mike", created_at: ago(21), is_admin: false, suspended: false, last_sign_in_at: ago(21), last_seen_at: ago(1, 5), email_confirmed_at: ago(21), terms_accepted_at: ago(21),
          orgs: [{ org_id: "o_green", name: "Greenleaf Mechanical", role: "tech", joined: ago(21), last_seen: ago(1, 5) }] },
        { id: "u_v1", email: "office@northbayhvac.ca", full_name: "Dana Fournier", created_at: ago(12), is_admin: false, suspended: false, last_sign_in_at: ago(12), last_seen_at: ago(12), email_confirmed_at: ago(12), terms_accepted_at: ago(12),
          orgs: [{ org_id: "o_north", name: "North Bay Heating", role: "admin", joined: ago(12), last_seen: ago(12) }] },
      ];
    },
    adminInvites: async () => Object.entries(team).flatMap(([orgId, list]) => list.filter((m) => m.pending).map((m, k) => ({ id: orgId + k, email: m.email, org_id: orgId, org_name: (orgs.find((o) => o.id === orgId) || {}).name, role: m.role, created_at: new Date(Date.now() - 2 * 86400000).toISOString(), invited_by: me.email }))),
    touchSeen: async () => {},
    adminCreateOrg: async (name, owner) => { const id = this_create(name); if (owner) team[id].push({ user_id: null, email: owner, full_name: "", role: "admin", pending: true }); return id; },
    sendInvite: async () => ({ ok: true }),
    deleteOrg: async (id) => { const i = orgs.findIndex((o) => o.id === id); if (i >= 0) orgs.splice(i, 1); },
  };
  function this_create(name) { const o = { id: "o_" + rid(), name, brand_color: "#1d6b3f", logo: null, phone: "", email: "", website: "", review_link: "", settings: { ...DEFAULT_SETTINGS }, onboarded: false, role: "admin" }; orgs.push(o); data[o.id] = []; team[o.id] = []; return o.id; }
}
