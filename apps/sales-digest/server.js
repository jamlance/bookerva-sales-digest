import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore, inkressApi, orderStatusName, isPaidStatus } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";
import { openMerchantTokens } from "@inkress/apps-core/merchant-tokens";
import { sendEmail, sesConfigured } from "@inkress/apps-core/ses";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) { console.error(`[sales-digest] Missing env: ${k}`); process.exit(1); }
}

const db = await openPg("sales_digest", `
  CREATE TABLE IF NOT EXISTS recipients (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL, email TEXT NOT NULL, name TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true, source TEXT NOT NULL DEFAULT 'manual',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (merchant_id, email)
  );
  CREATE TABLE IF NOT EXISTS settings (
    merchant_id BIGINT PRIMARY KEY, data JSONB NOT NULL DEFAULT '{}', last_sent DATE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE settings ADD COLUMN IF NOT EXISTS last_sent DATE;
  CREATE TABLE IF NOT EXISTS send_log (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL, range_label TEXT, currency TEXT,
    revenue NUMERIC, orders INTEGER, recipients JSONB, message_ids JSONB, auto BOOLEAN NOT NULL DEFAULT false,
    sent_by_id BIGINT, sent_by_name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE send_log ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS idx_sendlog_merchant ON send_log (merchant_id, created_at DESC);
`);

const app = express();
let tokens;
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID, clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE, frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
  onBootstrap: (entry) => {
    if (tokens && entry?.refreshToken) tokens.save(entry.merchantId, entry.refreshToken).catch(() => {});
    const m = entry?.data?.merchant;
    if (entry?.merchantId && m) db.run(`INSERT INTO settings (merchant_id, data) VALUES ($1, jsonb_build_object('merchant', $2::jsonb)) ON CONFLICT (merchant_id) DO UPDATE SET data = settings.data || jsonb_build_object('merchant', $2::jsonb)`,
      [entry.merchantId, JSON.stringify({ name: m.name || null, logo: m.logo || null, currency: m.currency_code || "JMD", email: m.email || null })]).catch(() => {});
  },
});
tokens = await openMerchantTokens("sales_digest", core.cfg);

const RANGES = { today: 0, yesterday: 1, "7d": 7, "30d": 30 };
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const curOf = (o) => o.currency?.code || o.currency_code || "JMD";
const DEFAULTS = { frequency: "daily", time: "08:00", range: "yesterday", currency: null, tz_offset: -5, target: null, accent: "#3b5bff" };

function rangeBounds(range, ref = new Date()) {
  const end = new Date(ref), start = new Date(ref);
  if (range === "today") start.setHours(0, 0, 0, 0);
  else if (range === "yesterday") { start.setDate(start.getDate() - 1); start.setHours(0, 0, 0, 0); end.setHours(0, 0, 0, 0); }
  else { start.setDate(start.getDate() - (RANGES[range] ?? 7)); }
  return { start, end };
}
// Previous comparable window (immediately preceding, same length).
function prevBounds(range, ref = new Date()) {
  const { start, end } = rangeBounds(range, ref);
  const len = end.getTime() - start.getTime();
  return { start: new Date(start.getTime() - len), end: new Date(start.getTime()) };
}

// Paginated, windowed fetch — pull pages (page_size 200) until orders predate `since`, so 7/30-day is complete.
async function fetchOrdersSince(accessToken, since, maxPages = 8) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await inkressApi(core.cfg, accessToken, `orders?limit=200&page=${page}&order=id desc`);
    const entries = r?.result?.entries || [];
    out.push(...entries);
    if (!entries.length) break;
    const oldest = new Date(entries[entries.length - 1].inserted_at || entries[entries.length - 1].created_at || 0).getTime();
    if (oldest < since.getTime()) break;
  }
  return out;
}

function summarize(all, start, end, currencyFilter) {
  const inRange = all.filter((o) => { const t = new Date(o.inserted_at || o.created_at || 0).getTime(); return t >= start.getTime() && t < end.getTime() && (!currencyFilter || curOf(o) === currencyFilter); });
  const paid = inRange.filter((o) => isPaidStatus(o));
  const revenue = round2(paid.reduce((s, o) => s + Number(o.total || 0), 0));
  return { orders: inRange.length, paid: paid.length, revenue, refunds: inRange.filter((o) => orderStatusName(o) === "refunded").length, paidOrders: paid };
}

async function computeDigest(accessToken, range, currencyFilter) {
  const { start, end } = rangeBounds(range);
  const all = await fetchOrdersSince(accessToken, prevBounds(range).start);
  const cur = summarize(all, start, end, currencyFilter);
  const prev = summarize(all, prevBounds(range).start, prevBounds(range).end, currencyFilter);
  const paid = cur.paidOrders;
  const currency = currencyFilter || paid[0] && curOf(paid[0]) || "JMD";

  // per-currency split
  const byCurMap = new Map();
  for (const o of paid) { const c = curOf(o); byCurMap.set(c, round2((byCurMap.get(c) || 0) + Number(o.total || 0))); }
  const by_currency = [...byCurMap.entries()].map(([c, revenue]) => ({ currency: c, revenue })).sort((a, b) => b.revenue - a.revenue);

  // new customers (first seen in window)
  const before = new Set(all.filter((o) => new Date(o.inserted_at || 0).getTime() < start.getTime()).map((o) => o.customer?.email).filter(Boolean));
  const rangeEmails = paid.map((o) => o.customer?.email).filter(Boolean);
  const newCustomers = [...new Set(rangeEmails)].filter((e) => !before.has(e)).length;

  // top customers + top products + by-day
  const custMap = new Map(), prodMap = new Map(), dayMap = new Map();
  for (const o of paid) {
    const cust = [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(" ") || o.customer?.email;
    if (cust) custMap.set(cust, round2((custMap.get(cust) || 0) + Number(o.total || 0)));
    for (const li of (o.lines || o.order_lines || o.order_items || [])) { const t = li.product_variant_name_frozen || li.title || li.name; if (t) prodMap.set(t, (prodMap.get(t) || 0) + Number(li.quantity ?? li.qty ?? 1)); }
    const d = new Date(o.inserted_at || o.created_at || 0).toISOString().slice(0, 10); dayMap.set(d, round2((dayMap.get(d) || 0) + Number(o.total || 0)));
  }
  const biggest = paid.slice().sort((a, b) => Number(b.total || 0) - Number(a.total || 0))[0];
  const pct = (a, b) => b ? Math.round(((a - b) / b) * 100) : (a ? 100 : 0);

  return {
    range, currency,
    revenue: cur.revenue, orders: cur.orders, paid: cur.paid, refunds: cur.refunds,
    aov: cur.paid ? round2(cur.revenue / cur.paid) : 0, new_customers: newCustomers,
    delta: { revenue: pct(cur.revenue, prev.revenue), paid: pct(cur.paid, prev.paid), aov: pct(cur.paid ? cur.revenue / cur.paid : 0, prev.paid ? prev.revenue / prev.paid : 0) },
    prev: { revenue: prev.revenue, paid: prev.paid },
    by_currency,
    by_day: [...dayMap.entries()].sort().map(([date, total]) => ({ date, total })),
    top_products: [...prodMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([title, qty]) => ({ title, qty })),
    top_customers: [...custMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, total]) => ({ name, total })),
    biggest: biggest ? { ref: biggest.reference_id || biggest.id, total: round2(Number(biggest.total || 0)), customer: biggest.customer ? [biggest.customer.first_name, biggest.customer.last_name].filter(Boolean).join(" ") || biggest.customer.email : null } : null,
  };
}

async function getSettings(mid) { const r = await db.one(`SELECT data, last_sent FROM settings WHERE merchant_id=$1`, [mid]); return { ...DEFAULTS, ...(r?.data || {}), merchant: r?.data?.merchant || null, last_sent: r?.last_sent || null }; }
async function listRecipients(mid, merchant) {
  let rows = await db.q(`SELECT * FROM recipients WHERE merchant_id=$1 ORDER BY id`, [mid]);
  if (!rows.length && merchant?.email) { await db.run(`INSERT INTO recipients (merchant_id, email, name, source) VALUES ($1,$2,$3,'merchant') ON CONFLICT DO NOTHING`, [mid, merchant.email, merchant.name]); rows = await db.q(`SELECT * FROM recipients WHERE merchant_id=$1 ORDER BY id`, [mid]); }
  return rows;
}

// ---- Digest preview --------------------------------------------------------
app.get("/api/digest", core.requireSession, async (req, res) => {
  const range = RANGES[req.query.range] !== undefined ? req.query.range : "7d";
  const currency = req.query.currency ? String(req.query.currency).toUpperCase() : null;
  try { const s = await getSettings(req.session.merchantId); res.json({ digest: await computeDigest(req.session.accessToken, range, currency), target: s.target, ses_configured: sesConfigured() }); }
  catch (err) { res.status(502).json({ error: "digest_failed", message: err?.message }); }
});

// ---- Recipients (full CRUD incl. edit) -------------------------------------
app.get("/api/recipients", core.requireSession, async (req, res) => { const s = await getSettings(req.session.merchantId); res.json({ recipients: await listRecipients(req.session.merchantId, s.merchant), ses_configured: sesConfigured() }); });
app.post("/api/recipients", core.requireSession, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "bad_email", message: "Enter a valid email." });
  await db.run(`INSERT INTO recipients (merchant_id, email, name, source) VALUES ($1,$2,$3,'manual') ON CONFLICT (merchant_id, email) DO UPDATE SET name=$3`, [req.session.merchantId, email, req.body?.name || null]);
  res.status(201).json({ ok: true });
});
app.patch("/api/recipients/:id", core.requireSession, async (req, res) => {
  const b = req.body || {};
  const r = await db.one(`SELECT * FROM recipients WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  if (!r) return res.status(404).json({ error: "not_found" });
  await db.run(`UPDATE recipients SET name=$1, email=$2, enabled=$3 WHERE id=$4`,
    [b.name !== undefined ? (b.name || null) : r.name, b.email ? String(b.email).trim().toLowerCase() : r.email, b.enabled != null ? !!b.enabled : r.enabled, r.id]);
  res.json({ ok: true });
});
app.delete("/api/recipients/:id", core.requireSession, async (req, res) => { await db.run(`DELETE FROM recipients WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]); res.json({ ok: true }); });

// ---- Settings (schedule + target + branding) -------------------------------
app.get("/api/settings", core.requireSession, async (req, res) => {
  const s = await getSettings(req.session.merchantId);
  res.json({ settings: { frequency: s.frequency, time: s.time, range: s.range, currency: s.currency, tz_offset: s.tz_offset, target: s.target, accent: s.accent }, background_ready: await tokens.hasToken(req.session.merchantId), ses_configured: sesConfigured() });
});
app.post("/api/settings", core.requireSession, async (req, res) => {
  const b = req.body || {};
  const data = {
    frequency: ["daily", "weekly", "off"].includes(b.frequency) ? b.frequency : "daily",
    time: String(b.time || "08:00").slice(0, 5), range: RANGES[b.range] !== undefined ? b.range : "yesterday",
    currency: b.currency ? String(b.currency).toUpperCase().slice(0, 3) : null, tz_offset: Number(b.tz_offset ?? -5),
    target: b.target != null && b.target !== "" ? round2(b.target) : null, accent: /^#[0-9a-f]{6}$/i.test(b.accent) ? b.accent : "#3b5bff",
  };
  await db.run(`INSERT INTO settings (merchant_id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (merchant_id) DO UPDATE SET data = settings.data || $2::jsonb, updated_at=now()`, [req.session.merchantId, JSON.stringify(data)]);
  res.json({ settings: data });
});

// ---- Send now --------------------------------------------------------------
async function deliverDigest(mid, digest, recips, settings, actor, auto) {
  const html = digestHtml(settings, digest);
  const subject = `${labelFor(digest.range)} sales — ${settings.merchant?.name || "your shop"}`;
  const ids = [], fails = [];
  for (const r of recips) { try { const out = await sendEmail({ to: r.email, subject, html }); ids.push({ email: r.email, id: out.messageId }); } catch (err) { fails.push({ email: r.email, error: err?.message }); } }
  await db.run(`INSERT INTO send_log (merchant_id, range_label, currency, revenue, orders, recipients, message_ids, auto, sent_by_id, sent_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [mid, labelFor(digest.range), digest.currency, digest.revenue, digest.paid, JSON.stringify(recips.map((r) => r.email)), JSON.stringify(ids), !!auto, actor?.id || null, auto ? "Auto" : actor?.name || null]);
  return { sent: ids.length, failed: fails.length, failures: fails };
}
app.post("/api/digest/send", core.requireSession, async (req, res) => {
  const range = RANGES[req.body?.range] !== undefined ? req.body.range : "yesterday";
  const currency = req.body?.currency ? String(req.body.currency).toUpperCase() : null;
  const s = await getSettings(req.session.merchantId);
  const recips = (await listRecipients(req.session.merchantId, s.merchant)).filter((r) => r.enabled);
  if (!recips.length) return res.status(400).json({ error: "no_recipients", message: "Add or enable at least one recipient." });
  if (!sesConfigured()) return res.status(400).json({ error: "email_off", message: "Email sending isn't configured." });
  let digest; try { digest = await computeDigest(req.session.accessToken, range, currency); } catch (err) { return res.status(502).json({ error: "digest_failed", message: err?.message }); }
  const r = await deliverDigest(req.session.merchantId, digest, recips, s, req.actor, false);
  res.json({ ...r, digest });
});

app.get("/api/log", core.requireSession, async (req, res) => res.json({ log: await db.q(`SELECT * FROM send_log WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 50`, [req.session.merchantId]) }));

// ---- Scheduler (in-container) — sends digests automatically -----------------
async function runScheduler() {
  if (!sesConfigured()) return;
  const rows = await db.q(`SELECT merchant_id, data, last_sent FROM settings`);
  const now = new Date();
  for (const row of rows) {
    const s = { ...DEFAULTS, ...(row.data || {}) };
    if (s.frequency === "off") continue;
    const local = new Date(now.getTime() + (Number(s.tz_offset) || 0) * 3600000);
    const localDate = local.toISOString().slice(0, 10);
    const [hh, mm] = String(s.time || "08:00").split(":").map(Number);
    if (local.getUTCHours() * 60 + local.getUTCMinutes() < (hh || 8) * 60 + (mm || 0)) continue; // not yet time today
    if (row.last_sent && String(row.last_sent).slice(0, 10) >= localDate) continue; // already today
    if (s.frequency === "weekly" && local.getUTCDay() !== 1) continue; // weekly = Mondays
    try {
      const at = await tokens.accessTokenFor(row.merchant_id);
      const recips = (await db.q(`SELECT * FROM recipients WHERE merchant_id=$1 AND enabled=true`, [row.merchant_id]));
      if (!recips.length) { await db.run(`UPDATE settings SET last_sent=$2 WHERE merchant_id=$1`, [row.merchant_id, localDate]); continue; }
      const digest = await computeDigest(at, s.range, s.currency);
      await deliverDigest(row.merchant_id, digest, recips, { ...s, merchant: row.data?.merchant }, null, true);
      await db.run(`UPDATE settings SET last_sent=$2 WHERE merchant_id=$1`, [row.merchant_id, localDate]);
      console.log(`[sales-digest] auto-sent ${s.range} digest to ${recips.length} for merchant ${row.merchant_id}`);
    } catch (err) { console.error(`[sales-digest] scheduler merchant ${row.merchant_id}: ${err?.message}`); }
  }
}
setInterval(() => { runScheduler().catch(() => {}); }, 5 * 60 * 1000);
setTimeout(() => { runScheduler().catch(() => {}); }, 20000);

core.mountSpaFallback();
app.listen(PORT, HOST, () => console.log(`[sales-digest] listening on ${HOST}:${PORT}`));

// ---- email + labels --------------------------------------------------------
function labelFor(range) { return ({ today: "Today's", yesterday: "Yesterday's", "7d": "7-day", "30d": "30-day" }[range]) || "Recent"; }
function fmt(n, c) { try { return new Intl.NumberFormat("en-JM", { style: "currency", currency: c, minimumFractionDigits: 0 }).format(n || 0); } catch { return `${c} ${(n || 0).toFixed(0)}`; } }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[x])); }
function deltaHtml(p) { if (!p) return ""; const up = p > 0, c = up ? "#16a34a" : p < 0 ? "#dc2626" : "#888"; return `<span style="color:${c};font-size:13px;font-weight:600;">${up ? "▲" : p < 0 ? "▼" : "–"} ${Math.abs(p)}%</span>`; }
function digestHtml(s, d) {
  const accent = s.accent || "#3b5bff";
  const logo = s.merchant?.logo;
  const shop = s.merchant?.name || "your shop";
  const prods = (d.top_products || []).map((p) => `<tr><td style="padding:4px 0;color:#444;">${esc(p.title)}</td><td align="right" style="padding:4px 0;color:#444;">${p.qty} sold</td></tr>`).join("");
  const custs = (d.top_customers || []).map((c) => `<tr><td style="padding:4px 0;color:#444;">${esc(c.name)}</td><td align="right" style="padding:4px 0;color:#444;">${fmt(c.total, d.currency)}</td></tr>`).join("");
  const goal = s.target ? `<div style="margin:10px 0 0;font-size:13px;color:#666;">Goal ${fmt(s.target, d.currency)} · <b>${Math.round((d.revenue / s.target) * 100)}%</b> reached</div>` : "";
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a;border:1px solid #eee;border-radius:14px;overflow:hidden;">
    <div style="height:6px;background:${esc(accent)};"></div><div style="padding:24px;">
    ${logo ? `<img src="${esc(logo)}" alt="${esc(shop)}" style="height:36px;margin-bottom:10px;border-radius:8px;">` : `<h2 style="margin:0 0 2px;">${esc(shop)}</h2>`}
    <p style="margin:0 0 18px;color:#777;">${labelFor(d.range)} sales digest</p>
    <table style="width:100%;border-collapse:collapse;margin-bottom:18px;"><tr>
      <td style="padding:14px;background:#f4f6fb;border-radius:10px;width:50%;"><div style="font-size:12px;color:#888;text-transform:uppercase;">Revenue</div><div style="font-size:26px;font-weight:700;">${fmt(d.revenue, d.currency)}</div>${deltaHtml(d.delta?.revenue)}</td>
      <td style="width:10px;"></td>
      <td style="padding:14px;background:#f4f6fb;border-radius:10px;width:50%;"><div style="font-size:12px;color:#888;text-transform:uppercase;">Paid orders</div><div style="font-size:26px;font-weight:700;">${d.paid}</div>${deltaHtml(d.delta?.paid)}</td>
    </tr></table>${goal}
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:14px 0 8px;">
      <tr><td style="padding:6px 0;color:#666;">Average order</td><td align="right" style="padding:6px 0;">${fmt(d.aov, d.currency)} ${deltaHtml(d.delta?.aov)}</td></tr>
      <tr><td style="padding:6px 0;color:#666;">New customers</td><td align="right" style="padding:6px 0;">${d.new_customers}</td></tr>
      <tr><td style="padding:6px 0;color:#666;">Refunds</td><td align="right" style="padding:6px 0;">${d.refunds}</td></tr>
      ${d.biggest ? `<tr><td style="padding:6px 0;color:#666;">Biggest order</td><td align="right" style="padding:6px 0;">${fmt(d.biggest.total, d.currency)}${d.biggest.customer ? ` · ${esc(d.biggest.customer)}` : ""}</td></tr>` : ""}
      ${d.by_currency && d.by_currency.length > 1 ? d.by_currency.map((c) => `<tr><td style="padding:6px 0;color:#666;">${esc(c.currency)} revenue</td><td align="right" style="padding:6px 0;">${fmt(c.revenue, c.currency)}</td></tr>`).join("") : ""}
    </table>
    ${prods ? `<div style="font-size:12px;color:#888;text-transform:uppercase;margin:14px 0 4px;">Top products</div><table style="width:100%;border-collapse:collapse;font-size:14px;">${prods}</table>` : ""}
    ${custs ? `<div style="font-size:12px;color:#888;text-transform:uppercase;margin:14px 0 4px;">Top customers</div><table style="width:100%;border-collapse:collapse;font-size:14px;">${custs}</table>` : ""}
    <p style="color:#aaa;font-size:12px;margin-top:22px;">${esc(shop)} · Sales Digest via Marketplace</p></div></div>`;
}
