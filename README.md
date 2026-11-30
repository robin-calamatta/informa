# Informa

A white-label app for HVAC and other service companies: customers, equipment, job history, to-dos, tune-up reminders, a morning push notification for the team, and automatic emails/texts to customers who opt in.

It installs on iPhone and Android from the browser (no app store), keeps working offline (changes sync when signal comes back), and each company gets its own logo and colours.

**Cost: $0** on the free tiers of Supabase (database + logins) and Cloudflare (hosting + daily reminders). Optional: Resend for customer emails (free up to 3,000/month), and any spare Android phone for free texts.

---

## Deploy (about 10 minutes)

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install
npm run setup
```

The script asks for:

1. **Your email.** You become the platform admin.
2. **A Supabase access token.** First create a free project at [supabase.com/dashboard](https://supabase.com/dashboard) and wait for it to finish starting. Then make a token at [supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens).
3. **A Resend API key (optional, recommended).** It sends customer reminders, team invites and password resets. At [resend.com](https://resend.com), add and verify a domain you own (it gives you a few DNS records to paste in), then create an API key.
4. **A Cloudflare sign-in.** A browser window opens; sign in or create a free account and click Allow.

It then sets up the database and security rules, deploys the app and the reminder service, and prints your app's address.

**Later code changes:** `npm run deploy` (reuses your saved answers in `.setup.json`. Keep that file private, and don't delete it: it holds the push notification keys).

**Run it on your computer:** `npm run dev` → http://localhost:8788. Other devices on the same Wi-Fi can use your computer's IP address. Before setup it opens in demo mode with sample data.

**Demo anytime:** add `?demo` to the address. Sample data only; nothing is saved.

**Tests:** `npm test` runs the database security tests (in-memory Postgres) and the reminder/push tests.

---

## First run: setting up a company (e.g. Greenleaf)

1. Open the app and **Create an account** with your admin email. You'll land in **Platform admin**.
2. **Create a company** → "Greenleaf Mechanical", and enter Jayden's email as its admin.
   - If Jayden already has an account, he's linked immediately.
   - If not, he gets an invite email (when Resend is set up) or you can copy the invite link. He's linked as soon as he signs up with that email.
3. The first time Jayden signs in, a 3-step setup asks for his **logo, brand colour, contact details, review link and maintenance plan**. After that, the whole app (and every customer email) uses his branding.
4. Jayden adds his own people in **Settings → Team**:
   | Role | Can do |
   |---|---|
   | **Admin** | Everything: company settings, branding, team, reminders |
   | **Technician** | Add and edit customers, equipment, jobs and to-dos |
   | **View only** | See customers and call/text/email them; can't change anything |

People can belong to several companies and switch between them from the company name at the top. As platform admin, you can see every company and user, create companies, and link or unlink anyone (Settings → Platform admin).

People can't start their own company without an invite. To allow open sign-ups later, set `allowSelfSignup: true` in `public/config.js` and run in the Supabase SQL editor:
`update platform_settings set value = 'true' where key = 'self_signup';`

## Installing on a phone

- **iPhone:** open the link in **Safari** → Share → **Add to Home Screen**. Open it from the home screen, then turn on **Settings → Reminders → Morning summary**. (Apple only allows notifications for web apps added to the home screen.)
- **Android:** open in **Chrome** → tap **Install app** (or ⋮ → Add to Home screen). Turn on the morning summary the same way.

## Using a custom domain (e.g. app.greenleafmech.com)

Run `npm run setup` and enter the domain when asked. Then:

1. Cloudflare dashboard → **Workers & Pages** → your project → **Custom domains** → add `app.greenleafmech.com`.
2. Where the domain's DNS lives (for greenleafmech.com: Namecheap → Domain List → Manage → **Advanced DNS**, or Wix if Wix manages its DNS), add a **CNAME** record: Host `app`, Value `your-project.pages.dev`.

The existing website on greenleafmech.com isn't affected: this only adds the `app.` subdomain.

## Calendar and phone sync

The **Calendar** tab shows booked visits, tune-ups due, follow-ups and warranty end dates for every customer, and updates as soon as anything changes. Book a visit from a customer's page or from any day on the calendar; a customer with a tune-up booked stops getting "time to book" reminders.

**Calendar → Sync to phone** gives each company a private calendar link (served by the reminder service at `/cal/<token>.ics`). Subscribing to it in iPhone Calendar, Google Calendar or Outlook shows the same dates there. Phones refresh it on their own schedule (iPhone about hourly; Google can take several hours). Admins can replace the link if it's ever shared by mistake.

## Automatic messages and the law

Customers only get automatic messages if someone turns on **Automatic reminders** on their profile and ticks that the customer agreed. The app saves that date, which Canada's anti-spam law (CASL) requires. Every email has a one-click "stop these reminders" link and every text says "Reply STOP to opt out". When someone replies STOP to a text, switch their reminders off.

What goes out (each company chooses in Settings → Reminders):

- **Tune-up reminders:** 14 days before each tune-up is due (configurable).
- **Review requests:** 2 days after a job.
- **Check-ins:** a week after a repair or install.

Quote follow-ups are never automatic. Nothing is ever sent twice.

## Free texts with an Android phone

Settings → Reminders → **Text messages**. Install the free [textbee](https://textbee.dev) app on any spare Android phone with a SIM, create an API key in its dashboard and paste it in. Keep that phone plugged in and on Wi-Fi. Texts cost whatever the phone plan charges.

## Billing (Stripe)

Each company pays for Informa itself. Defaults (change them in **Platform admin → Settings**):

| | Monthly | Yearly |
|---|---|---|
| Base (includes 3 users) | $19 CAD | $190 CAD (two months free) |
| Each extra user | $5 | $50 |

- **New companies get a 30-day free trial, no card needed.** Admins see a banner 7 days before it ends, plus emails at 7, 3 and 1 days.
- **Subscribing** opens Stripe's secure checkout. Unused trial days carry over. Extra users are added or removed on the subscription automatically as the team changes (prorated).
- **Payment fails →** 14-day grace period. Everything keeps working, with a red banner and emails to the company's admins (on day 1, day 7 and 2 days before lock).
- **After the grace period, or when a trial ends unpaid →** the company becomes **read-only**: people can still look things up and export, but can't make changes, and automatic reminders stop. Paying unlocks it instantly.
- **Cancel** is in Settings → Billing (through Stripe). Access continues to the end of the paid period.

**You, as platform admin:**
- **Companies tab:** each company's billing state. Open one to **Make free** (never charged), **Set trial end** (extend a trial or unlock a lapsed one), **Turn off** (blocks everyone; data is kept), open it in Stripe, link or remove users, or delete it.
- **Users tab:** add people to companies, remove them, **suspend sign-in**, or delete an account.
- **Billing tab:** monthly recurring revenue, renewals in the next 30 days, trials ending, failed payments, cancellations and locked companies.
- **Daily email** to you whenever something needs attention, and an email when someone subscribes, a payment fails, or someone cancels.
- **Settings tab:** prices, trial length, grace period, and the Gmail account that sends billing emails. Without one, it uses Resend if set up.

**Turning it on:** run `npm run setup` again and paste your Stripe **secret key** when asked. It creates the product, prices, webhook and customer billing page in Stripe for you.

1. Start with the **test** key (`sk_test_…`). Pay with card `4242 4242 4242 4242`, any future date, any CVC. Use `4000 0000 0000 0341` to test a failed payment.
2. In Stripe: **Settings → Billing → Subscriptions and emails**, turn on **Smart Retries** and the customer emails for failed payments and upcoming renewals. Also fill in your business details and turn on **Stripe Tax** if you're registered for HST.
3. When everything looks right, run `npm run setup` again with the **live** key (`sk_live_…`).

Never paste your Stripe key into chat or commit it. Setup keeps it in `.setup.json` (private to your computer) and in Cloudflare's encrypted secrets.

## Terms, privacy and the app tour

- `public/legal/terms.html` (Terms of Service, including the app licence) and `public/legal/privacy.html` are written for an Ontario business, PIPEDA and CASL. Your business name and support email are filled in from setup. **Have a lawyer review them before you take real payments.**
- Everyone accepts them when they sign up. If you change them, change `termsVersion` in `public/config.js` and run `npm run deploy`; everyone is asked to accept the new version on their next visit.
- New users get a short tour the first time they open a company. It can be replayed anytime from **Settings → Help → App tour**. The **Getting started** checklist on Today walks new companies through their first customer, job, booking, notifications, team and email.
- **Insights** (bottom tab) shows billed revenue, jobs, plan income and members, repeat customers, the reminders Informa sent and the tune-ups they led to, and replacement leads.

## Email campaigns

Customers → **Email customers** (admins). Pick a group (everyone, due for a tune-up, plan members, no job in a year, older systems, air conditioning, or people you choose), start from a template, add personal details like {first name} and {next tune-up}, preview it as each customer will see it, send yourself a test, then send now or schedule it.

- **Permission (CASL):** by default it goes to customers who agreed to reminders, had a job in the last 2 years, or were added in the last 6 months. There's a stricter "only people who agreed" option. Anyone who unsubscribed is never included.
- **Every email** ends with the company name, mailing address (asked for once), phone/email/website and an unsubscribe link. Unsubscribing stops campaigns and automatic reminders.
- **Sending:** one personal email at a time from the company's connected Gmail (or Resend), checked every 5 minutes, up to 400 a day by default (Gmail allows about 500; set `campaignDailyLimit` in company settings for Google Workspace). Large lists continue over the following days. Progress, failures and skips are shown per recipient, and a campaign can be cancelled while sending.

## QuickBooks

**Import** (Settings → Import & export) works with QuickBooks Online, QuickBooks Desktop and any spreadsheet. Re-importing an updated file shows what changed, adds what's new, and only deletes what you tick. Undo is available after each import.

**Automatic sync with QuickBooks Online** (Settings → QuickBooks):
- Customers, invoices and sales receipts come in as customers and jobs, matched to anyone already here.
- Changes arrive within a minute or two (Intuit webhooks), with a nightly catch-up and a weekly full check.
- Blank fields never erase anything; notes are added to. Anything deleted or made inactive in QuickBooks is listed for an admin to approve, never deleted automatically.
- Read-only: Informa never changes anything in QuickBooks.
- Uses Intuit's free Builder tier (500,000 reads a month); each company uses a few hundred.

Setting it up:
1. developer.intuit.com → create an app (QuickBooks Online and Payments). Add the Redirect URI `<worker>/qb/callback` in its Settings.
2. `npm run setup` → paste the Client ID and Client secret (Development keys + `sandbox` to test).
3. In the Intuit app's Webhooks page: endpoint `<worker>/qb/webhook`, tick Customer, Invoice and SalesReceipt, save, copy the Verifier Token, and run `npm run setup` again to paste it.
4. For real companies: Get production keys in the Intuit app (Terms: `/legal/terms.html`, Privacy: `/legal/privacy.html`, Disconnect URL: `/#settings/quickbooks`), add the same Redirect URI and webhook under Production, and run `npm run setup` with the production keys.

Note: Cloudflare's free Workers plan limits processing time per run. A company's first sync with several thousand customers and invoices may need the $5/month Workers plan.

## How it's built

| Part | Where | What it does |
|---|---|---|
| `public/` | Cloudflare Pages | The installable web app (plain JavaScript, no build step) |
| `supabase/schema.sql` | Supabase | Tables, row-level security (companies can never see each other's data), invite and admin functions |
| `reminder-worker/` | Cloudflare Worker | Runs at 7 am Toronto time: emails/texts customers who opted in, pushes each team a summary |
| `shared/` | Worker | Reminder rules, message wording, Web Push encryption |

**Good to know:**
- Supabase pauses free projects after a week with no activity. The daily reminder run reads the database every morning, which should keep it awake. If it ever pauses, restore it from the Supabase dashboard (no data is lost).
- Free Supabase projects have no automatic backups. Use **Settings → Export & backup** now and then.
- The platform name is in `public/config.js` (`platformName`) and `reminder-worker/wrangler.toml` (`PLATFORM_NAME`); run `npm run deploy` after changing it.
