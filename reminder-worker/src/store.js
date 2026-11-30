// Talks to Supabase with the service key (server-side only; bypasses row-level security on purpose).
export function supabaseStore(env, fetchImpl = fetch) {
  const base = String(env.SUPABASE_URL).replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  // Older Supabase keys are JWTs and also go in Authorization; newer "sb_secret_" keys only go in apikey.
  const headers = { apikey: key, "Content-Type": "application/json", ...(String(key).startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}) };
  const enc = encodeURIComponent;

  async function call(method, path, body, prefer) {
    const res = await fetchImpl(`${base}/rest/v1${path}`, {
      method, headers: prefer ? { ...headers, Prefer: prefer } : headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Supabase ${method} ${path.split("?")[0]} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  return {
    orgs: () => call("GET", "/organizations?select=id,name,brand_color,phone,email,website,review_link,settings"),
    org: async (id) => (await call("GET", `/organizations?id=eq.${enc(id)}&select=id,name,brand_color,phone,email,website,review_link,settings`))[0] || null,
    orgByCalendarToken: async (t) => (await call("GET", `/organizations?calendar_token=eq.${enc(t)}&select=id,name,settings`))[0] || null,
    customers: (orgId) => call("GET", `/customers?org_id=eq.${enc(orgId)}&select=id,data,unsub_token`),
    saveCustomer: (orgId, id, data) => call("PATCH", `/customers?org_id=eq.${enc(orgId)}&id=eq.${enc(id)}`, { data, updated_at: new Date().toISOString() }),
    integration: async (orgId) => (await call("GET", `/org_integrations?org_id=eq.${enc(orgId)}&select=textbee_api_key,textbee_device_id,gmail_address,gmail_app_password`))[0] || null,
    sent: async (dedupe) => (await call("GET", `/notify_log?dedupe=eq.${enc(dedupe)}&select=id&limit=1`)).length > 0,
    log: (row) => call("POST", "/notify_log?on_conflict=dedupe", row, "resolution=ignore-duplicates,return=minimal"),
    pushSubs: (orgId, userId) => call("GET", `/push_subs?org_id=eq.${enc(orgId)}${userId ? `&user_id=eq.${enc(userId)}` : ""}&select=endpoint,p256dh,auth`),
    deleteSub: (endpoint, orgId) => call("DELETE", `/push_subs?endpoint=eq.${enc(endpoint)}&org_id=eq.${enc(orgId)}`),
    invite: async (orgId, token) => (await call("GET", `/invites?org_id=eq.${enc(orgId)}&token=eq.${enc(token)}&accepted_at=is.null&select=email,role,token`))[0] || null,
    /** "admin" | "tech" | "viewer" | "platform" | null */
    roleOf: async (userId, orgId) => {
      const admin = await call("GET", `/platform_admins?user_id=eq.${enc(userId)}&select=user_id`);
      if (admin.length) return "platform";
      const m = await call("GET", `/memberships?org_id=eq.${enc(orgId)}&user_id=eq.${enc(userId)}&select=role`);
      return m.length ? m[0].role : null;
    },
    // ---- email campaigns
    campaign: async (id) => (await call("GET", `/campaigns?id=eq.${enc(id)}&select=*`))[0] || null,
    campaignsDue: (nowIso) => call("GET", `/campaigns?status=in.(scheduled,sending)&scheduled_at=lte.${enc(nowIso)}&order=scheduled_at.asc&select=*`),
    campaignLock: async (id, now = new Date()) => {
      const until = new Date(now.getTime() + 14 * 60000).toISOString();
      const rows = await call("PATCH", `/campaigns?id=eq.${enc(id)}&or=(lock_until.is.null,lock_until.lt.${enc(now.toISOString())})`, { lock_until: until }, "return=representation");
      return rows.length > 0;
    },
    updateCampaign: (id, patch) => call("PATCH", `/campaigns?id=eq.${enc(id)}`, patch, "return=minimal"),
    campaignQueue: (id, limit) => call("GET", `/campaign_messages?campaign_id=eq.${enc(id)}&status=eq.queued&order=id.asc&limit=${Number(limit) || 1}&select=*`),
    updateCampaignMessage: (id, patch) => call("PATCH", `/campaign_messages?id=eq.${enc(id)}`, patch, "return=minimal"),
    campaignSentSince: async (orgId, sinceIso) => (await call("GET", `/campaign_messages?org_id=eq.${enc(orgId)}&status=eq.sent&sent_at=gte.${enc(sinceIso)}&select=id`)).length,
    campaignCounts: async (id) => {
      const rows = await call("GET", `/campaign_messages?campaign_id=eq.${enc(id)}&select=status`);
      const n = { queued: 0, sent: 0, failed: 0, skipped: 0 };
      for (const r of rows) n[r.status] = (n[r.status] || 0) + 1;
      return n;
    },
    // ---- QuickBooks
    qbConnections: () => call("GET", "/qb_connections?select=*"),
    qbConnection: async (orgId) => (await call("GET", `/qb_connections?org_id=eq.${enc(orgId)}&select=*`))[0] || null,
    qbByRealm: (realm) => call("GET", `/qb_connections?realm_id=eq.${enc(realm)}&select=*`),
    qbSave: (row) => call("POST", "/qb_connections?on_conflict=org_id", row, "resolution=merge-duplicates,return=minimal"),
    qbUpdate: (orgId, patch) => call("PATCH", `/qb_connections?org_id=eq.${enc(orgId)}`, patch, "return=minimal"),
    qbDelete: (orgId) => call("DELETE", `/qb_connections?org_id=eq.${enc(orgId)}`),
    /** Claims the sync for this company unless another one started in the last 10 minutes. */
    qbLock: async (orgId, now = new Date()) => {
      const stale = new Date(now.getTime() - 10 * 60000).toISOString();
      const rows = await call("PATCH", `/qb_connections?org_id=eq.${enc(orgId)}&or=(sync_started_at.is.null,sync_started_at.lt.${enc(stale)})`, { sync_started_at: now.toISOString() }, "return=representation");
      return rows.length > 0;
    },
    upsertCustomers: async (orgId, list) => {
      for (let i = 0; i < list.length; i += 200) {
        const now = new Date().toISOString();
        await call("POST", "/customers?on_conflict=org_id,id", list.slice(i, i + 200).map(({ id, _v, ...data }) => ({ org_id: orgId, id, data, updated_at: now })), "resolution=merge-duplicates,return=minimal");
      }
    },
    // ---- billing
    billing: async (orgId) => (await call("GET", `/org_billing?org_id=eq.${enc(orgId)}&select=*`))[0] || null,
    billingByCustomer: async (cus) => (cus ? (await call("GET", `/org_billing?stripe_customer_id=eq.${enc(cus)}&select=*`))[0] || null : null),
    updateBilling: (orgId, patch) => call("POST", "/org_billing?on_conflict=org_id", { org_id: orgId, ...patch }, "resolution=merge-duplicates,return=minimal"),
    pricing: async () => ((await call("GET", "/platform_settings?key=eq.pricing&select=value"))[0] || {}).value || {},
    setPricing: (value) => call("PATCH", "/platform_settings?key=eq.pricing", { value }),
    platformGmail: async () => ((await call("GET", "/platform_secrets?key=eq.gmail&select=value"))[0] || {}).value || null,
    eventSeen: async (id, type) => (await call("POST", "/stripe_events?on_conflict=id", { id, type }, "resolution=ignore-duplicates,return=representation")).length === 0,
    memberCount: async (orgId) => (await call("GET", `/memberships?org_id=eq.${enc(orgId)}&select=user_id`)).length,
    emailsFor: async (ids) => (ids.length ? (await call("GET", `/profiles?id=in.(${ids.map(enc).join(",")})&select=email`)).map((p) => p.email).filter(Boolean) : []),
    async orgAdminEmails(orgId) { return this.emailsFor((await call("GET", `/memberships?org_id=eq.${enc(orgId)}&role=eq.admin&select=user_id`)).map((m) => m.user_id)); },
    async platformAdminEmails() { return this.emailsFor((await call("GET", "/platform_admins?select=user_id")).map((m) => m.user_id)); },
    orgsWithBilling: async () => {
      const [orgs, bills, mems] = await Promise.all([
        call("GET", "/organizations?select=id,name,disabled"), call("GET", "/org_billing?select=*"), call("GET", "/memberships?select=org_id"),
      ]);
      const count = {}; for (const m of mems) count[m.org_id] = (count[m.org_id] || 0) + 1;
      return orgs.map((o) => ({ ...o, billing: bills.find((b) => b.org_id === o.id) || null, members: count[o.id] || 0 }));
    },
    activeOrgIds: async () => (await call("POST", "/rpc/active_org_ids", {})).map((x) => (typeof x === "string" ? x : Object.values(x)[0])),
    // ---- account admin (Supabase Auth admin API)
    setUserBanned: async (userId, banned) => {
      const res = await fetchImpl(`${base}/auth/v1/admin/users/${enc(userId)}`, { method: "PUT", headers, body: JSON.stringify({ ban_duration: banned ? "876000h" : "none" }) });
      if (!res.ok) throw new Error(`Couldn't update that user (${res.status})`);
    },
    deleteUser: async (userId) => {
      const res = await fetchImpl(`${base}/auth/v1/admin/users/${enc(userId)}`, { method: "DELETE", headers });
      if (!res.ok) throw new Error(`Couldn't delete that user (${res.status})`);
    },
    isPlatformAdmin: async (userId) => (await call("GET", `/platform_admins?user_id=eq.${enc(userId)}&select=user_id`)).length > 0,
    /** Checks a signed-in user's access token with Supabase and returns their id. */
    userFromToken: async (jwt) => {
      const res = await fetchImpl(`${base}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${jwt}` } });
      if (!res.ok) return null;
      const u = await res.json();
      return u && u.id ? u : null;
    },
  };
}
