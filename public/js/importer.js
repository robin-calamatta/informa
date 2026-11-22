/* Import customers and past invoices from QuickBooks (Online or Desktop) or any spreadsheet.
   Everything here runs in the browser (and in Node for tests): the file never leaves the device until the
   person confirms the import. Reads .csv and .xlsx with no libraries. */

/* ---------------------------------------------------------------- reading files */

/** Splits CSV text into rows of cells. Handles quotes, escaped quotes, line breaks inside quotes,
    a byte-order mark, and comma, semicolon or tab separators. */
export function parseCsv(text) {
  text = String(text).replace(/^﻿/, "");
  const firstLine = text.slice(0, text.indexOf("\n") > -1 ? text.indexOf("\n") : text.length);
  const count = (ch) => firstLine.split(ch).length - 1;
  const sep = [",", ";", "\t"].sort((a, b) => count(b) - count(a))[0];
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"' && cell === "") q = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const xmlText = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");
const attr = (s, name) => { const m = s.match(new RegExp(`\\b${name}="([^"]*)"`)); return m ? m[1] : null; };

/** Minimal zip reader: lists entries and inflates the ones asked for. */
function openZip(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This file isn't a valid Excel (.xlsx) file.");
  const count = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
  const files = {}, dec = new TextDecoder();
  for (let k = 0; k < count && dv.getUint32(p, true) === 0x02014b50; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    files[dec.decode(u8.subarray(p + 46, p + 46 + nlen))] = { method, csize, off };
    p += 46 + nlen + elen + clen;
  }
  return {
    has: (n) => !!files[n],
    async text(n) {
      const f = files[n]; if (!f) return null;
      const start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true);
      const data = u8.slice(start, start + f.csize);
      if (f.method === 0) return dec.decode(data);
      if (f.method !== 8) throw new Error("This Excel file uses compression we can't read. Save it as CSV and try again.");
      const out = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
      return dec.decode(out);
    },
  };
}
const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/\d+$/, "").toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

/** Reads the first sheet of an .xlsx file into rows of cells (numbers stay numbers, for dates). */
export async function parseXlsx(buf) {
  const zip = openZip(buf);
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = await zip.text("xl/workbook.xml"), rels = await zip.text("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const first = wb.match(/<sheet\b[^>]*>/);
    const rid = first && (attr(first[0], "r:id") || attr(first[0], "id"));
    const rel = rid && [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, "Id") === rid);
    if (rel) { const t = attr(rel, "Target"); sheetPath = t.startsWith("/") ? t.slice(1) : "xl/" + t.replace(/^\.\//, ""); }
  }
  const ssXml = await zip.text("xl/sharedStrings.xml");
  const shared = ssXml ? [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlText(t[1])).join("")) : [];
  const xml = await zip.text(sheetPath);
  if (!xml) throw new Error("Couldn't find a sheet in this Excel file.");
  const rows = [];
  for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const r = Number(attr(rm[1], "r")) - 1, row = [];
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = cm[1], inner = cm[2] || "", t = attr(a, "t"), ref = attr(a, "r");
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let val = "";
      if (t === "s") val = shared[Number(v)] ?? "";
      else if (t === "inlineStr") val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlText(x[1])).join("");
      else if (t === "str" || t === "e") val = v != null ? xmlText(v) : "";
      else if (t === "b") val = v === "1" ? "TRUE" : "FALSE";
      else if (v != null && v !== "") val = Number(v);
      row[ref ? colIndex(ref) : row.length] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = "";
    rows[r >= 0 ? r : rows.length] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

/** Reads a File (from an <input type=file>) into rows. */
export async function readFile(file) {
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".xls")) throw new Error("That's an older Excel file (.xls). Open it in Excel and save it as .xlsx or .csv, then try again.");
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));
  if (head[0] === 0x50 && head[1] === 0x4b) return parseXlsx(buf);           // "PK" = zip = .xlsx
  if (head[0] === 0xd0 && head[1] === 0xcf) throw new Error("That's an older Excel file (.xls). Save it as .xlsx or .csv, then try again.");
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.includes("�")) text = new TextDecoder("windows-1252").decode(buf);  // QuickBooks Desktop CSVs are often Windows-encoded
  return parseCsv(text);
}

/* ---------------------------------------------------------------- matching columns */

export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();

/** Header names used by QuickBooks Online (Customers page and Customer Contact List report),
    QuickBooks Desktop (customer list export), and common spreadsheets. */
export const CUSTOMER_FIELDS = {
  name: { label: "Customer name", alias: ["customer", "customer full name", "customer name", "display name", "customer display name", "name", "client", "client name", "account name", "contact name", "full name"] },
  first: { label: "First name", alias: ["first name", "given name", "first"] },
  last: { label: "Last name", alias: ["last name", "family name", "surname", "last"] },
  company: { label: "Company", alias: ["company", "company name", "business name", "organization"] },
  phone: { label: "Phone", alias: ["phone", "phone numbers", "phone number", "main phone", "primary phone", "telephone", "tel", "home phone", "work phone", "phone 1"] },
  mobile: { label: "Mobile", alias: ["mobile", "mobile phone", "cell", "cell phone", "alt phone", "alternate phone", "phone 2", "other phone"] },
  email: { label: "Email", alias: ["email", "e mail", "email address", "main email", "primary email", "emails"] },
  address: { label: "Full address", alias: ["service address", "billing address", "full billing address", "bill address", "bill to address", "address", "full address", "mailing address"] },
  address2: { label: "Other address (if the first is blank)", alias: ["shipping address", "full shipping address", "ship to address", "ship address"] },
  street: { label: "Street", alias: ["street address", "street", "billing street", "bill street", "billing address line 1", "address line 1", "address 1", "street1", "billing address 1"] },
  street2: { label: "Street line 2", alias: ["address line 2", "address 2", "street2", "billing address line 2", "billing address 2", "unit", "suite"] },
  city: { label: "City", alias: ["city", "billing city", "bill city", "town", "city town", "bill to city"] },
  province: { label: "Province / state", alias: ["province", "state", "province state", "state province", "billing province", "billing state", "bill state", "billing state province", "prov", "region"] },
  postal: { label: "Postal / ZIP code", alias: ["postal code", "postal", "zip", "zip code", "billing zip", "billing postal code", "billing zip postal code", "zip postal code", "postcode", "bill zip"] },
  notes: { label: "Notes", alias: ["notes", "note", "customer notes", "memo", "comments"] },
};
export const HISTORY_FIELDS = {
  date: { label: "Date", alias: ["date", "transaction date", "txn date", "invoice date", "service date"] },
  type: { label: "Transaction type", alias: ["transaction type", "type", "txn type"] },
  num: { label: "Invoice number", alias: ["num", "no", "number", "invoice no", "invoice #", "invoice number", "ref no", "doc number", "#"] },
  customer: { label: "Customer", alias: ["customer", "customer full name", "customer name", "name", "customer project", "client", "customer job", "source name"] },
  memo: { label: "Description", alias: ["memo description", "memo", "description", "product service description", "line description", "product service", "item", "service", "item description", "product service memo"] },
  amount: { label: "Amount", alias: ["amount", "total", "line amount", "sales", "total amount", "invoice total"] },
};

/** Finds the header row (QuickBooks reports put a few title lines above it) and maps columns to fields. */
export function detect(rows, fields) {
  let best = { idx: 0, score: -1, map: {} };
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const heads = (rows[i] || []).map(norm), map = {}, used = new Set();
    for (const [key, f] of Object.entries(fields)) {
      for (const a of f.alias) { const c = heads.findIndex((h, j) => h === a && !used.has(j)); if (c >= 0) { map[key] = c; used.add(c); break; } }
    }
    const score = Object.keys(map).length;
    if (score > best.score) best = { idx: i, score, map };
  }
  const heads = (rows[best.idx] || []).map(norm);
  // QuickBooks Desktop splits addresses over "Bill to 1" … "Bill to 5" (or "Ship to …").
  if (fields === CUSTOMER_FIELDS && best.map.address === undefined && best.map.street === undefined) {
    for (const kind of ["bill to", "ship to"]) {
      const cols = heads.map((h, j) => (new RegExp(`^${kind} [1-5]$`).test(h) ? j : -1)).filter((j) => j >= 0);
      if (cols.length) { best.map.addressLines = cols; break; }
    }
  }
  return { headerRow: best.idx, map: best.map, headers: (rows[best.idx] || []).map((h) => String(h ?? "").trim()) };
}

/* ---------------------------------------------------------------- cleaning values */

const val = (row, i) => (i == null || i < 0 ? "" : String(row[i] ?? "").trim());
const digits = (s) => String(s || "").replace(/\D/g, "");
/** "Phone: (705) 555-1234 Mobile: 705 555 9876" → "(705) 555-1234" (the first number). */
export function firstPhone(s) {
  s = String(s || "").trim(); if (!s) return "";
  const m = s.match(/\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(\s*(x|ext\.?)\s*\d+)?/i);
  return (m ? m[0] : s).trim().replace(/^[:\s]+/, "");
}
/** Every phone number in a cell like "Phone: … Mobile: …". */
export function allPhones(s) { return [...String(s || "").matchAll(/\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(\s*(x|ext\.?)\s*\d+)?/gi)].map((m) => m[0].trim()); }
const phoneKey = (s) => digits(s).slice(-10);
const nameKey = (s) => norm(s).replace(/\b(mr|mrs|ms|dr|inc|ltd|llc|corp)\b/g, "").replace(/\s+/g, " ").trim();
/** Both ways a name might be written: "Marchetti, Linda" and "Linda Marchetti". */
const flip = (s) => { const t = String(s || ""); if (!t.includes(",")) return t; const [last, ...rest] = t.split(","); return `${rest.join(" ").trim()} ${last.trim()}`; };
const nameKeys = (s) => [...new Set([nameKey(s), nameKey(flip(s))].filter(Boolean))];
const tidyAddress = (s) => String(s || "").replace(/\r?\n|\r/g, ", ").replace(/\s*,\s*(,\s*)*/g, ", ").replace(/\s+/g, " ").replace(/^, |, $/g, "").trim();

export function parseAmount(v) {
  if (typeof v === "number") return v;
  let s = String(v || "").trim(); if (!s) return 0;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[^0-9.,]/g, "");
  if (/,\d{2}$/.test(s) && !/\.\d{2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");   // 1.234,56
  else s = s.replace(/,/g, "");
  const n = Number(s) || 0;
  return neg ? -n : n;
}
const pad = (n) => String(n).padStart(2, "0");
/** Dates as QuickBooks writes them: 2025-03-14, 03/14/2025 or 14/03/2025 (order chosen by the caller), "Mar 14, 2025", or an Excel date number. */
export function parseDate(v, order = "mdy") {
  if (typeof v === "number" && v > 20000 && v < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
  const s = String(v || "").trim(); if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) { let y = +m[3]; if (y < 100) y += 2000; return order === "dmy" ? valid(y, +m[2], +m[1]) : valid(y, +m[1], +m[2]); }
  const t = Date.parse(s);
  if (!isNaN(t) && /[a-z]/i.test(s)) { const d = new Date(t); return valid(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
  return null;
}
function valid(y, mo, d) {
  if (y < 1950 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d)); if (dt.getUTCMonth() !== mo - 1) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}
/** Picks day/month order from the data: any first number over 12 means day-first. */
export function guessDateOrder(values) {
  let dmy = 0, mdy = 0;
  for (const v of values) { const m = String(v || "").match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}$/); if (!m) continue; if (+m[1] > 12) dmy++; if (+m[2] > 12) mdy++; }
  return dmy > mdy ? "dmy" : "mdy";
}

const isTotalRow = (row) => { const first = row.map((c) => String(c ?? "").trim()).find(Boolean) || ""; return /^(total|grand total)\b/i.test(first); };

/* ---------------------------------------------------------------- customers */

/** The key a customer is remembered by between imports: their name as written in the sheet. */
export const importKey = (name) => "sheet:" + nameKey(name);
const same = {
  name: (a, b) => nameKeys(a).some((k) => nameKeys(b).includes(k)),
  phone: (a, b) => phoneKey(a) === phoneKey(b),
  email: (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase(),
  address: (a, b) => norm(a) === norm(b),
};
/** Turns spreadsheet rows into a plan: customers to add, changes to customers already here (field by field),
    customers that match exactly, and previously imported customers that are missing from this file. */
export function planCustomers(rows, headerRow, map, existing, opts = {}) {
  // opts.keyPrefix: which linked customers count as "missing" if absent ("sheet:" for file imports, "qb:" for QuickBooks sync).
  // map.key: a column holding a permanent ID (QuickBooks customer Id), used instead of the name.
  const prefix = opts.keyPrefix || "sheet:";
  const byKey = new Map(), byEmail = new Map(), byPhone = new Map(), byName = new Map();
  const index = (c) => {
    if (c.importKey) byKey.set(c.importKey, c);
    if (c.email) byEmail.set(c.email.toLowerCase(), c);
    if (phoneKey(c.phone).length >= 7) byPhone.set(phoneKey(c.phone), c);
    for (const k of nameKeys(c.name)) if (!byName.has(k)) byName.set(k, c);
  };
  existing.forEach(index);
  const out = { add: [], changes: [], same: [], missing: [], skipped: 0, total: 0 };
  const seen = new Set();
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (!row.some((c) => String(c ?? "").trim()) || isTotalRow(row)) continue;
    out.total++;
    const first = val(row, map.first), last = val(row, map.last), company = val(row, map.company);
    let name = val(row, map.name) || [first, last].filter(Boolean).join(" ") || company;
    if (name.includes(":")) name = [first, last].filter(Boolean).join(" ") || name.split(":")[0];   // Desktop "Customer:Job"
    name = name.replace(/\s+/g, " ").trim();
    if (!name) { out.skipped++; continue; }
    const email = (val(row, map.email).match(/[^\s,;:<>]+@[^\s,;:<>]+\.[a-z]{2,}/i) || [""])[0].toLowerCase();
    const phone = firstPhone(val(row, map.phone)) || firstPhone(val(row, map.mobile));
    const others = [...allPhones(val(row, map.phone)), ...allPhones(val(row, map.mobile))].filter((x, i, a) => phoneKey(x) !== phoneKey(phone) && a.findIndex((y) => phoneKey(y) === phoneKey(x)) === i);
    let address = tidyAddress(val(row, map.address)) || tidyAddress(val(row, map.address2));
    const cityLine = [val(row, map.city), [val(row, map.province), val(row, map.postal)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    if (!address && map.addressLines) {
      const skip = new Set([name, company, [first, last].filter(Boolean).join(" ")].filter(Boolean).map(norm));
      address = tidyAddress(map.addressLines.map((j) => val(row, j)).filter((x) => x && !skip.has(norm(x))).join(", "));
    }
    if (!address) address = tidyAddress([val(row, map.street), val(row, map.street2), cityLine].filter(Boolean).join(", "));
    else if (cityLine && !address.toLowerCase().includes(val(row, map.city).toLowerCase() || cityLine.toLowerCase())) address = tidyAddress(`${address}, ${cityLine}`);
    const notesParts = [val(row, map.notes)];
    if (company && company !== name) notesParts.push(`Company: ${company}`);
    if (others.length) notesParts.push(`Other phone: ${others.join(", ")}`);
    const key = map.key !== undefined && val(row, map.key) ? prefix + val(row, map.key) : importKey(name);
    // Never merge two records that each have their own QuickBooks ID.
    const fits = (m) => m && !(m.importKey && m.importKey.startsWith("qb:") && key.startsWith("qb:") && m.importKey !== key);
    const c = { name, phone, email, address, notes: notesParts.filter(Boolean).join("\n"), importKey: key };
    // With permanent IDs, a customer already claimed by one ID can't be claimed by another (two people, same name).
    const free = (m) => fits(m) && !(map.key !== undefined && seen.has(m));
    const match = byKey.get(key) || [email && byEmail.get(email), phoneKey(phone).length >= 7 && byPhone.get(phoneKey(phone)), ...nameKeys(name).map((k) => byName.get(k))].find(free);
    if (match) {
      if (seen.has(match)) continue;          // the same person twice in the file
      seen.add(match);
      // A change is a value in the sheet that differs from the app. Blank cells never erase anything,
      // and notes are added to rather than replaced, so notes written in the app are kept.
      const fields = {};
      for (const k of ["name", "phone", "email", "address"]) if (c[k] && !same[k](c[k], match[k])) fields[k] = { from: match[k] || "", to: c[k] };
      if (c.notes && !(match.notes || "").includes(c.notes)) fields.notes = { from: match.notes || "", to: [match.notes, c.notes].filter(Boolean).join("\n"), added: c.notes };
      // A file import never takes over a customer linked to QuickBooks; QuickBooks sync does link file-imported ones.
      const keepKey = (match.importKey || "").startsWith("qb:") && !key.startsWith("qb:");
      const finalKey = keepKey ? match.importKey : key;
      const linkOnly = match.id && match.importKey !== finalKey;
      if (Object.keys(fields).length) out.changes.push({ id: match.id, name: match.name, fields, importKey: finalKey });
      else out.same.push({ id: match.id, name: match.name, importKey: finalKey, relink: linkOnly });
      continue;
    }
    out.add.push(c); index(c); seen.add(c);
  }
  // Customers brought in by an earlier import who aren't in this file. Never ones added by hand.
  out.missing = existing.filter((c) => c.importKey && c.importKey.startsWith(prefix) && c.id && !seen.has(c) && !c.qbDeleted).map((c) => ({ id: c.id, name: c.name, phone: c.phone, jobs: (c.visits || []).length }));
  return out;
}

/* ---------------------------------------------------------------- past invoices → service history */

const SKIP_TYPES = /payment|credit|refund|deposit|estimate|quote|journal|expense|bill|statement|transfer|check|cheque|purchase|charge/i;
const KEEP_TYPES = /invoice|sales receipt|receipt|sale|cash sale/i;
/** Guesses the job type from the description. */
export function guessVisitType(text) {
  const s = String(text || "").toLowerCase();
  if (/tune|maint|clean|inspect|service plan|annual|check ?up|seasonal|preventative|preventive|pm\b/.test(s)) return "Maintenance";
  const unit = "(furnace|a\\/?c|air condition\\w*|unit|system|boiler|heat pump|water heater|mini.?split|ductless)";
  if (new RegExp(`install|new ${unit}|${unit} (replacement|upgrade)|replace(d|ment)? (the |old )?${unit}|upgrade`).test(s)) return "Install";
  if (/estimate|quote/.test(s)) return "Estimate";
  if (/repair|fix|diagnos|no heat|no cool|not working|service call|leak|igniter|ignitor|motor|capacitor|part/.test(s)) return "Repair";
  return "Other";
}

/** Groups invoice lines into one job per invoice, matched to customers by name. */
export function planHistory(rows, headerRow, map, customers, opts = {}) {
  const order = opts.dateOrder || "mdy";
  const keyOf = (s) => nameKey(s);
  const byName = new Map();
  for (const c of customers) for (const k of nameKeys(c.name)) if (!byName.has(k)) byName.set(k, c);
  const groups = new Map(); let current = "", skippedTypes = 0, badDates = 0, total = 0;
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const filled = row.map((c) => String(c ?? "").trim()).filter(Boolean);
    if (!filled.length) continue;
    if (isTotalRow(row)) continue;
    // QuickBooks detail reports put the customer's name on its own line above their transactions.
    if (filled.length === 1 && !parseDate(filled[0], order) && map.customer !== undefined && !val(row, map.customer)) { current = filled[0]; continue; }
    if (filled.length === 1 && map.date !== undefined && !val(row, map.date)) { current = filled[0]; continue; }
    total++;
    const type = val(row, map.type);
    if (type && (SKIP_TYPES.test(type) && !KEEP_TYPES.test(type))) { skippedTypes++; continue; }
    const date = parseDate(map.date !== undefined ? row[map.date] : "", order);
    if (!date) { badDates++; continue; }
    const cust = (val(row, map.customer) || current).replace(/\s+/g, " ").trim();
    if (!cust) continue;
    // "Parent:Child" sub-customers in QuickBooks → use the parent (the homeowner).
    const custName = cust.includes(":") ? cust.split(":")[0].trim() : cust;
    const num = val(row, map.num);
    const k = `${keyOf(custName)}|${num || date}`;
    const g = groups.get(k) || { customer: custName, num, date, amount: 0, memos: [] };
    g.amount += parseAmount(map.amount !== undefined ? row[map.amount] : 0);
    const memo = val(row, map.memo); if (memo && !g.memos.includes(memo)) g.memos.push(memo);
    if (date < g.date) g.date = date;
    groups.set(k, g);
  }
  const jobs = [...groups.values()].map((g) => {
    const text = g.memos.join(" · ");
    return {
      customer: g.customer, num: g.num, date: g.date, amount: Math.round(g.amount * 100) / 100,
      type: guessVisitType(text), summary: (g.memos[0] || (g.num ? `Invoice ${g.num}` : "Imported job")).slice(0, 80),
      notes: [g.memos.length > 1 ? g.memos.join("\n") : "", `Imported from QuickBooks${g.num ? ` · invoice ${g.num}` : ""}`].filter(Boolean).join("\n"),
      ref: g.num ? `qb:${g.num}` : `qb:${keyOf(g.customer)}:${g.date}:${Math.round(g.amount * 100)}`,
    };
  }).sort((a, b) => a.date.localeCompare(b.date));
  const matched = [], changed = [], unmatched = new Map(); let already = 0;
  for (const j of jobs) {
    const c = (opts.resolve && opts.resolve(j.customer)) || nameKeys(j.customer).map((k) => byName.get(k)).find(Boolean);
    if (!c) { if (!unmatched.has(keyOf(j.customer))) unmatched.set(keyOf(j.customer), { name: j.customer, jobs: [] }); unmatched.get(keyOf(j.customer)).jobs.push(j); continue; }
    const v = (c.visits || []).find((x) => x.ref === j.ref);
    if (!v) { matched.push({ ...j, customerId: c.id }); continue; }
    const fields = {};
    if (v.date !== j.date) fields.date = { from: v.date, to: j.date };
    if (Math.round((Number(v.amount) || 0) * 100) !== Math.round(j.amount * 100)) fields.amount = { from: Number(v.amount) || 0, to: j.amount };
    if (j.summary && v.summary !== j.summary) fields.summary = { from: v.summary || "", to: j.summary };
    if (Object.keys(fields).length) changed.push({ customerId: c.id, customer: c.name, visitId: v.id, ref: j.ref, num: j.num, fields });
    else already++;
  }
  // Jobs from an earlier import, inside the dates this file covers, that aren't in it any more.
  const refs = new Set(jobs.map((j) => j.ref));
  const from = jobs.length ? jobs[0].date : null, to = jobs.length ? jobs[jobs.length - 1].date : null;
  const missing = [];
  if (from) for (const c of customers) for (const v of c.visits || []) {
    if (v.ref && v.ref.startsWith("qb:") && !refs.has(v.ref) && v.date >= from && v.date <= to) missing.push({ customerId: c.id, customer: c.name, visitId: v.id, date: v.date, summary: v.summary, amount: Number(v.amount) || 0 });
  }
  return { jobs, matched, changed, missing, unmatched: [...unmatched.values()], already, skippedTypes, badDates, total, from, to };
}
