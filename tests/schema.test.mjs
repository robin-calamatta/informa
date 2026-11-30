// Runs supabase/schema.sql in an in-memory Postgres with a stand-in for Supabase's auth schema,
// then checks that companies can't see each other's data and that the admin/invite flows work.
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}', banned_until timestamptz, last_sign_in_at timestamptz, email_confirmed_at timestamptz);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant execute on all functions in schema auth to anon, authenticated;
`);
await db.exec(readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8")); // runs twice cleanly

const U = { robin: "11111111-1111-1111-1111-111111111111", jayden: "22222222-2222-2222-2222-222222222222", tech: "33333333-3333-3333-3333-333333333333", other: "44444444-4444-4444-4444-444444444444" };
const emails = { robin: "robin@example.com", jayden: "jayden@greenleafmech.com", tech: "tech@example.com", other: "owner@otherhvac.com" };

async function as(who, sql, params = []) {
  await db.exec("reset role");
  if (who) {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [U[who], JSON.stringify({ sub: U[who], email: emails[who] })]);
    await db.exec("set role authenticated");
  } else {
    await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claims', '', false)`);
    await db.exec("set role anon");
  }
  try { return (await db.query(sql, params)).rows; } finally { await db.exec("reset role"); }
}
const signup = async (who) => db.query("insert into auth.users (id, email) values ($1, $2)", [U[who], emails[who].toUpperCase()]);
const fails = async (p, re) => { await assert.rejects(p, re); };

// Setup script: the database starts empty except for Robin's admin email.
await db.query("insert into platform_admin_emails (email) values ($1)", [emails.robin]);
assert.equal((await db.query("select count(*)::int n from organizations")).rows[0].n, 0, "starts empty");
for (const w of ["robin", "jayden", "tech", "other"]) await signup(w);
await as("robin", "select claim_invites()");

// Strangers can't start their own company while self-signup is off.
await fails(as("other", "select create_organization('Rogue Co')"), /set up by invitation/);

// Robin creates Greenleaf and links Jayden (who already signed up) as its admin.
const [{ admin_create_org: green }] = await as("robin", "select admin_create_org('Greenleaf Mechanical', $1)", [emails.jayden]);
assert.equal((await db.query("select email from profiles where id = $1", [U.jayden])).rows[0].email, emails.jayden, "profile email lower-cased");

const jOrgs = await as("jayden", "select o.name, m.role from memberships m join organizations o on o.id = m.org_id where m.user_id = auth.uid()");
assert.deepEqual(jOrgs, [{ name: "Greenleaf Mechanical", role: "admin" }]);
assert.equal((await as("jayden", "select is_platform_admin() a"))[0].a, false);
assert.equal((await as("robin", "select is_platform_admin() a"))[0].a, true);

// Robin creates a second company for someone who hasn't signed up yet: they're linked when they do.
const [{ admin_create_org: other }] = await as("robin", "select admin_create_org('Northern Air Ltd', 'new.owner@northernair.ca')");
await db.query("insert into auth.users (id, email) values ('55555555-5555-5555-5555-555555555555', 'new.owner@northernair.ca')");
U.newowner = "55555555-5555-5555-5555-555555555555"; emails.newowner = "new.owner@northernair.ca";
assert.equal((await as("newowner", "select claim_invites() n"))[0].n, 1);
assert.equal((await as("newowner", "select role from memberships where user_id = auth.uid()"))[0].role, "admin");
await as("robin", "select add_member($1, $2, 'admin')", [other, emails.other]);
await as("other", "insert into customers (org_id, id, data) values ($1, 'c_other1', '{\"name\":\"Secret Customer\"}')", [other]);

// Jayden brands his company and adds a customer.
await as("jayden", "update organizations set brand_color = '#226633', onboarded = true where id = $1", [green]);
await as("jayden", "insert into customers (org_id, id, data) values ($1, 'c_green1', '{\"name\":\"Linda\",\"autoNotify\":{\"on\":true}}')", [green]);

// Isolation: neither company can see or touch the other's data.
assert.equal((await as("jayden", "select * from customers")).length, 1);
assert.equal((await as("jayden", "select * from customers where org_id = $1", [other])).length, 0);
assert.equal((await as("jayden", "select * from organizations")).length, 1);
await as("jayden", "update customers set data = '{\"name\":\"hacked\"}' where org_id = $1", [other]);
assert.equal((await db.query("select data->>'name' n from customers where org_id = $1", [other])).rows[0].n, "Secret Customer", "cross-company update blocked");
await fails(as("jayden", "insert into customers (org_id, id, data) values ($1, 'c_x', '{}')", [other]), /row-level security/);
await fails(as("jayden", "select add_member($1, 'x@y.com', 'tech')", [other]), /company admins/);
await fails(as("jayden", "select admin_list_users()"), /Platform admins only/);
await fails(as("jayden", "update organizations set name = 'mine' where id = $1 returning id", [other]).then((r) => { if (!r.length) throw new Error("row-level security: no rows"); }), /row-level security/);

// Team: Jayden adds an existing user directly, and invites someone new.
const linked = (await as("jayden", "select add_member($1, $2, 'tech') r", [green, emails.tech]))[0].r;
assert.equal(linked.status, "linked");
const invited = (await as("jayden", "select add_member($1, 'newtech@example.com', 'tech') r", [green]))[0].r;
assert.equal(invited.status, "invited");
const team = await as("jayden", "select email, role, pending from org_team($1)", [green]);
assert.equal(team.length, 3);

// A tech can work with customers but not change branding or add people.
assert.equal((await as("tech", "select * from customers")).length, 1);
assert.equal((await as("tech", "update organizations set name = 'x' where id = $1 returning id", [green])).length, 0);
await fails(as("tech", "select add_member($1, 'z@z.com', 'tech')", [green]), /company admins/);
await fails(as("tech", "insert into invites (org_id, email) values ($1, 'q@q.com')", [green]), /row-level security/);

// A view-only member can read customers but not change them.
await db.query("insert into auth.users (id, email) values ('66666666-6666-6666-6666-666666666666', 'office@greenleafmech.com')");
U.viewer = "66666666-6666-6666-6666-666666666666"; emails.viewer = "office@greenleafmech.com";
assert.equal((await as("jayden", "select add_member($1, $2, 'viewer') r", [green, emails.viewer]))[0].r.status, "linked");
assert.equal((await as("viewer", "select * from customers")).length, 1);
assert.equal((await as("viewer", "update customers set data = '{\"name\":\"x\"}' returning id")).length, 0, "viewer can't edit");
await fails(as("viewer", "insert into customers (org_id, id, data) values ($1, 'c_v', '{}')", [green]), /row-level security/);
assert.equal((await as("viewer", "delete from customers returning id")).length, 0, "viewer can't delete");
await fails(as("jayden", "select add_member($1, 'x@x.com', 'owner')", [green]), /Unknown role/);

// Each company has its own calendar link; admins can replace it, techs can't.
const tok1 = (await as("tech", "select calendar_token t from organizations where id = $1", [green]))[0].t;
assert.match(tok1, /^[0-9a-f]{36}$/);
const tok2 = (await as("jayden", "select rotate_calendar_token($1) t", [green]))[0].t;
assert.notEqual(tok1, tok2);
await fails(as("tech", "select rotate_calendar_token($1)", [green]), /Only company admins/);

// Integrations are write-only for the app, saved through admin-only functions (saving twice works).
await as("jayden", "select set_sms_integration($1, 'old-key', '')", [green]);
await as("jayden", "select set_sms_integration($1, 'secret-key', 'dev1')", [green]);
await as("jayden", "select set_gmail_integration($1, 'Greenleaf.Mech@gmail.com', 'abcd efgh ijkl mnop')", [green]);
await as("jayden", "select set_gmail_integration($1, 'greenleaf.mech@gmail.com', '')", [green]); // address only: keeps password
let st = (await as("tech", "select org_integration_status($1) s", [green]))[0].s;
assert.deepEqual(st, { sms: true, gmail: "greenleaf.mech@gmail.com" });
assert.equal((await db.query("select gmail_app_password p from org_integrations where org_id = $1", [green])).rows[0].p, "abcdefghijklmnop");
await fails(as("tech", "select set_gmail_integration($1, 'x@gmail.com', 'pw')", [green]), /Only company admins/);
await fails(as("other", "select org_integration_status($1) s", [green]).then((r) => { if (r[0].s === null) throw new Error("hidden"); }), /hidden/);
await as("jayden", "select set_gmail_integration($1, '', '')", [green]);
st = (await as("jayden", "select org_integration_status($1) s", [green]))[0].s;
assert.equal(st.gmail, null, "disconnecting Gmail clears it");
await fails(as("jayden", "select textbee_api_key from org_integrations"), /permission denied/);
assert.equal((await as("tech", "select org_sms_configured($1) c", [green]))[0].c, true);

// Platform admin: sees everything, creates a company for someone, links users to several companies.
const orgs = await as("robin", "select name, members, customers from admin_list_orgs()");
assert.equal(orgs.length, 2);
const [{ admin_create_org: third }] = await as("robin", "select admin_create_org('Muskoka Comfort', $1)", [emails.jayden]);
const users = await as("robin", "select email, orgs from admin_list_users()");
const jay = users.find((u) => u.email === emails.jayden);
assert.equal(jay.orgs.length, 2, "Jayden now belongs to two companies");
assert.equal((await as("jayden", "select * from organizations")).length, 2);
// activity: opening the app records "last active" for the person and for that company
const [{ id: greenId }] = await as("jayden", "select id from organizations where name <> 'Muskoka Comfort' limit 1");
await as("jayden", "select touch_seen($1)", [greenId]);
const jay2 = (await as("robin", "select last_seen_at, orgs from admin_list_users() where email = $1", [emails.jayden]))[0];
assert.ok(jay2.last_seen_at, "last active recorded");
assert.ok(jay2.orgs.find((o) => o.org_id === greenId).last_seen, "per-company last active recorded");
assert.ok(jay2.orgs.every((o) => o.joined), "join dates listed");
assert.ok((await as("robin", "select last_active from admin_list_orgs() where id = $1", [greenId]))[0].last_active, "company last active");
await fails(as("jayden", "select * from admin_list_invites()"), /Platform admins only/);
await as("robin", "select * from admin_list_invites()");
await as("robin", "delete from memberships where org_id = $1 and user_id = $2", [third, U.jayden]);
assert.equal((await as("jayden", "select * from organizations")).length, 1, "admin unlinked him");
assert.equal((await as("robin", "select * from customers")).length, 2, "platform admin can see all customers");

// Invite links.
const tok = (await db.query("select token from invites where email = 'newtech@example.com'")).rows[0].token;
assert.ok((await as("other", "select accept_invite($1) o", [tok]))[0].o);
await fails(as("other", "select accept_invite($1)", [tok]), /already been used/);

// Push subscriptions only for your own companies.
await as("tech", "insert into push_subs (endpoint, org_id, user_id, p256dh, auth) values ('https://push.example/1', $1, auth.uid(), 'k', 'a')", [green]);
await fails(as("tech", "insert into push_subs (endpoint, org_id, user_id, p256dh, auth) values ('https://push.example/2', $1, auth.uid(), 'k', 'a')", [other]), /row-level security/);

// Public unsubscribe works without signing in, and only with the right token.
const unsub = (await db.query("select unsub_token from customers where id = 'c_green1'")).rows[0].unsub_token;
const info = (await as(null, "select unsubscribe_info($1) i", [unsub]))[0].i;
assert.equal(info.org, "Greenleaf Mechanical"); assert.equal(info.off, false);
assert.equal((await as(null, "select unsubscribe($1) ok", [unsub]))[0].ok, true);
assert.equal((await as(null, "select unsubscribe_info($1) i", [unsub]))[0].i.off, true);
assert.equal((await as(null, "select unsubscribe_info('nope') i"))[0].i, null);
assert.ok((await db.query("select data from customers where id = 'c_green1'")).rows[0].data.emailOptOut, "unsubscribing also stops campaign emails");

// Email campaigns: admins create them, duplicates and bad addresses are dropped, techs can't, other companies can't see them.
const recips = [{ customer_id: "c1", email: "A@Example.com", name: "Ann" }, { customer_id: "c2", email: "a@example.com", name: "Ann again" }, { customer_id: "c3", email: "not-an-email", name: "Bad" }, { customer_id: "c4", email: "bo@example.com", name: "Bo" }];
const camp = (await as("jayden", "select create_campaign($1, 'Fall', 'Furnace tune-ups', 'Hi {first name}', 'Everyone', $2::jsonb) id", [green, JSON.stringify(recips)]))[0].id;
const cRow = (await as("jayden", "select * from campaigns where id = $1", [camp]))[0];
assert.equal(cRow.total, 2, "one per address, invalid skipped"); assert.equal(cRow.status, "scheduled");
assert.deepEqual((await as("jayden", "select email from campaign_messages where campaign_id = $1 order by email", [camp])).map((r) => r.email), ["a@example.com", "bo@example.com"]);
await fails(as("tech", "select create_campaign($1, 'x', 's', 'b', '', $2::jsonb)", [green, JSON.stringify(recips)]), /Only company admins/);
assert.equal((await as("tech", "select * from campaigns")).length, 0, "techs don't see campaigns");
assert.equal((await as("other", "select * from campaigns")).length, 0, "other companies don't see them");
await fails(as("jayden", "insert into campaigns (org_id, subject, body) values ($1, 's', 'b')", [green]), /permission denied|row-level security/);
await fails(as("jayden", "select create_campaign($1, 'x', '', 'b', '', $2::jsonb)", [green, JSON.stringify(recips)]), /subject/);
await as("jayden", "select cancel_campaign($1)", [camp]);
const cancelled = (await as("jayden", "select status, skipped from campaigns where id = $1", [camp]))[0];
assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.skipped, 2);
await fails(as("other", "select cancel_campaign($1)", [camp]), /Not allowed/);
await fails(as(null, "select * from customers"), /permission denied/);
await fails(as(null, "select claim_invites()"), /permission denied/);

// ---------------- billing
const state = async (o) => (await db.query("select billing_state($1) s", [o])).rows[0].s;
assert.equal(await state(green), "trial", "new companies start on a free trial");
const bs = (await as("tech", "select org_billing_status($1) b", [green]))[0].b;
assert.equal(bs.state, "trial"); assert.equal(bs.pricing.base_month, 1900); assert.equal(bs.pricing.prices, undefined, "Stripe ids not exposed");
assert.equal((await as("newowner", "select org_billing_status($1) b", [green]))[0].b, null, "other companies can't see it");
assert.ok((await as("jayden", "select * from org_billing")).length === 1);
await fails(as("jayden", "update org_billing set comp = true returning org_id").then((r) => { if (!r.length) throw new Error("permission denied: no rows"); }), /permission denied/);

// Trial over, no subscription: locked = read-only.
await db.query("update org_billing set trial_ends_at = now() - interval '1 day' where org_id = $1", [green]);
assert.equal(await state(green), "locked");
assert.equal((await as("jayden", "select * from customers")).length, 1, "locked companies can still read (and export)");
await fails(as("jayden", "insert into customers (org_id, id, data) values ($1, 'c_locked', '{}')", [green]), /row-level security/);
assert.equal((await as("jayden", "update customers set data = '{\"name\":\"x\"}' returning id")).length, 0, "no edits while locked");
assert.ok(!(await db.query("select * from active_org_ids()")).rows.some((r) => r.active_org_ids === green), "reminders pause while locked");
assert.equal((await as("robin", "select count(*)::int n from customers where org_id = $1", [green]))[0].n, 1);

// Paid subscription: active. Missed payment: grace (still works) then locked after 14 days.
await db.query("update org_billing set status = 'active', stripe_subscription_id = 'sub_1' where org_id = $1", [green]);
assert.equal(await state(green), "active");
await db.query("update org_billing set status = 'past_due', past_due_since = now() - interval '3 days' where org_id = $1", [green]);
assert.equal(await state(green), "grace");
await as("jayden", "insert into customers (org_id, id, data) values ($1, 'c_grace', '{\"name\":\"g\"}')", [green]);
assert.ok((await as("tech", "select org_billing_status($1) b", [green]))[0].b.grace_ends_at, "grace end date shown");
await db.query("update org_billing set past_due_since = now() - interval '15 days' where org_id = $1", [green]);
assert.equal(await state(green), "locked");

// Platform admin: make free, disable, extend trial. Company admins can't.
await fails(as("jayden", "select admin_set_comp($1, true)", [green]), /Platform admins only/);
await as("robin", "select admin_set_comp($1, true)", [green]);
assert.equal(await state(green), "free");
await as("robin", "select admin_set_disabled($1, true)", [green]);
assert.equal(await state(green), "disabled");
assert.equal((await as("jayden", "select * from customers")).length, 0, "disabled companies can't be opened");
assert.equal((await as("robin", "select count(*)::int n from customers where org_id = $1", [green]))[0].n, 2, "platform admin still can");
await as("robin", "select admin_set_disabled($1, false)", [green]);
await as("robin", "select admin_set_comp($1, false)", [green]);
await db.query("update org_billing set status = 'trialing', stripe_subscription_id = null where org_id = $1", [green]);
await as("robin", "select admin_set_trial($1, now() + interval '10 days')", [green]);
assert.equal(await state(green), "trial");
const lo = (await as("robin", "select name, state, comp, disabled from admin_list_orgs() where id = $1", [green]))[0];
assert.deepEqual(lo, { name: "Greenleaf Mechanical", state: "trial", comp: false, disabled: false });
await as("robin", "select admin_set_pricing($1)", [JSON.stringify({ base_month: 2400, prices: { hack: 1 } })]);
assert.equal((await db.query("select value->>'base_month' v, value->'prices' p from platform_settings where key='pricing'")).rows[0].v, "2400");
assert.deepEqual((await db.query("select value->'prices' p from platform_settings where key='pricing'")).rows[0].p, {}, "price ids only set by the server");

// Suspended users show in the admin list.
await db.query("update auth.users set banned_until = now() + interval '100 years' where id = $1", [U.tech]);
assert.equal((await as("robin", "select suspended from admin_list_users() where email = $1", [emails.tech]))[0].suspended, true);

// Terms acceptance and platform email secrets.
await as("jayden", "select accept_terms('2026-11-20')");
assert.equal((await db.query("select terms_version v from profiles where id = $1", [U.jayden])).rows[0].v, "2026-11-20");
await as("robin", "select set_platform_gmail('Informa.App@gmail.com', 'abcd efgh ijkl mnop')");
assert.equal((await as("robin", "select platform_email_status() s"))[0].s, "informa.app@gmail.com");
assert.equal((await as("jayden", "select platform_email_status() s"))[0].s, null);
await fails(as("robin", "select * from platform_secrets"), /permission denied/);

console.log("schema tests passed");
