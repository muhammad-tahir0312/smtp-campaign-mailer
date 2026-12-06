#!/usr/bin/env node
// smtp-campaign-mailer: send personalised HTML emails from a CSV through any SMTP mailbox,
// on a schedule, under your provider's hourly limit, with an optional copy in your Sent folder.
//
//   node send.mjs recipients.csv                    dry run (default): checks everything, writes previews, sends nothing
//   node send.mjs recipients.csv --test me@x.com    sends one email per template to a test address
//   node send.mjs recipients.csv --send             really sends, on the schedule in .env; safe to stop and re-run
//
// All settings live in .env next to this file (see .env.example and README.md).
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tls from 'node:tls';

const here = dirname(fileURLToPath(import.meta.url));
const SENT_LOG = join(here, 'sent-log.csv');

// ---------------- settings ----------------
export function readEnv(path = join(here, '.env')) {
  return Object.fromEntries(
    (existsSync(path) ? readFileSync(path, 'utf8') : '')
      .split(/\r?\n/)
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/))
      .filter(Boolean)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')]),
  );
}
const yes = (v, dflt) => (v === undefined || v === '' ? dflt : /^(yes|true|1|on)$/i.test(v));

function readConfig(env) {
  const port = Number(env.SMTP_PORT || 587);
  return {
    smtp: {
      host: env.SMTP_HOST,
      port,
      secure: yes(env.SMTP_SECURE, port === 465), // 465 = TLS from the start; 587 = STARTTLS
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
    fromName: env.FROM_NAME || '',
    fromEmail: env.FROM_EMAIL || env.SMTP_USER,
    replyTo: env.REPLY_TO || env.FROM_EMAIL || env.SMTP_USER,
    subject: env.SUBJECT || '',
    template: env.TEMPLATE || 'templates/default.html',
    templateColumn: (env.TEMPLATE_COLUMN || '').trim(),
    saveToSent: yes(env.SAVE_TO_SENT, false),
    imap: { host: env.IMAP_HOST || '', port: Number(env.IMAP_PORT || 993), folder: env.SENT_FOLDER || '' },
    // VAR_BRAND_NAME=Acme in .env becomes {{brand_name}} in every template and the subject.
    vars: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('VAR_')).map(([k, v]) => [k.slice(4).toLowerCase(), v])),
  };
}

// ---------------- CSV ----------------
// Minimal RFC 4180 parser (quoted fields, "" escapes, newlines inside quotes). Headers become snake_case keys:
// "First Name" -> first_name.
export const fieldKey = (h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header = [], ...data] = rows;
  const keys = header.map(fieldKey);
  return data.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

// ---------------- placeholders ----------------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*(?:\|\s*(url|raw))?\s*\}\}/gi;
export const placeholdersIn = (template) => [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1].toLowerCase()))];

// {{name}} is HTML-escaped, {{name|url}} is URL-encoded (for values inside links), {{name|raw}} is inserted as-is.
export function fill(template, values, { html = true } = {}) {
  return template.replace(PLACEHOLDER, (_, name, filter) => {
    const value = values[name.toLowerCase()] ?? '';
    if (filter?.toLowerCase() === 'url') return encodeURIComponent(value);
    if (filter?.toLowerCase() === 'raw' || !html) return value;
    return esc(value);
  });
}

function firstNameOf(row) {
  const given = row.first_name || (row.name || '').split(/\s+/)[0] || '';
  if (!given || /^[#=@]/.test(given) || given.includes('@')) return 'there';
  return given.charAt(0).toUpperCase() + given.slice(1).toLowerCase();
}

// ---------------- plain-text part ----------------
const ENTITIES = { nbsp: ' ', amp: '&', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: '-', mdash: '-', middot: '·', rarr: '->', larr: '<-', quot: '"', lt: '<', gt: '>', zwnj: '', hellip: '...' };
export const toText = (html) =>
  html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|title|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const text = label.replace(/<[^>]+>/g, '').trim();
      return text ? `${text} (${href.replace(/&amp;/g, '&')})` : '';
    })
    .replace(/<(br|\/p|\/h[1-6]|\/tr|\/div|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => (n === '847' ? '' : String.fromCodePoint(Number(n))))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name] ?? m)
    .replace(/[ \t]+/g, ' ').replace(/^ +/gm, '').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();

// ---------------- recipients ----------------
const isEmail = (s) => /^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}$/.test(s);

export function plan(rows, cfg, { alreadySent = new Set() } = {}) {
  if (!rows.length || !('email' in rows[0])) throw new Error('The CSV needs an "email" column.');
  const seen = new Set();
  const queue = [], skipped = [];
  for (const row of rows) {
    const email = (row.email || '').toLowerCase();
    if (/^(yes|true|1|skip)$/i.test(row.skip || '')) { skipped.push(`marked skip: ${email}`); continue; }
    if (!isEmail(email)) { skipped.push(`bad email: "${row.email}"`); continue; }
    if (seen.has(email)) { skipped.push(`duplicate: ${email}`); continue; }
    if (alreadySent.has(email)) { skipped.push(`already sent: ${email}`); continue; }
    seen.add(email);
    const template = (cfg.templateColumn && row[fieldKey(cfg.templateColumn)]) || cfg.template;
    queue.push({ email, template, values: { ...cfg.vars, ...row, email, first_name: firstNameOf(row), unsubscribe_url: `mailto:${cfg.replyTo}?subject=Unsubscribe` } });
  }
  return { queue, skipped };
}

// ---------------- schedule ----------------
export function parseDuration(text) {
  const m = String(text || '').trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)$/i);
  if (!m) throw new Error(`BATCH_EVERY="${text}" isn't a duration; use e.g. 30m, 1h, 5h`);
  return Math.round(Number(m[1]) * (/^m/i.test(m[2]) ? 60_000 : 3_600_000));
}
function tzOffsetMs(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}
// Wall-clock time in a time zone -> real instant (two passes handle DST edges).
export function zoned(ymd, hhmm, tz) {
  const [y, mo, d] = ymd.split('-').map(Number), [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - tzOffsetMs(new Date(guess), tz);
  t = guess - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}
const fmt = (date, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
const ymdIn = (date, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(date);

export function readSchedule(env) {
  const tz = env.TIMEZONE || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw new Error(`TIMEZONE="${tz}" isn't a time zone; use e.g. Europe/London or Asia/Dubai`); }
  const maxPerHour = Number(env.MAX_PER_HOUR || 60);
  if (!(maxPerHour > 0)) throw new Error('MAX_PER_HOUR must be a number above 0');
  const batchSize = Math.max(0, Math.floor(Number(env.BATCH_SIZE || 0)));
  const every = parseDuration(env.BATCH_EVERY || '1h');
  const dates = (env.SEND_DATES || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const d of dates) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`SEND_DATES: "${d}" isn't YYYY-MM-DD`);
  const hours = (env.SEND_HOURS || '').trim();
  const hm = hours ? hours.match(/^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/) : null;
  if (hours && !hm) throw new Error(`SEND_HOURS="${hours}" should look like 09:00-18:00`);
  return { tz, maxPerHour, gapMs: Math.ceil(3_600_000 / maxPerHour), batchSize, every, dates, from: hm?.[1] || '00:00', to: hm?.[2] || '23:59' };
}

// Batch start times inside SEND_HOURS on each SEND_DATES day (or every day from today), never in the past.
function batchSlots(sc, count, now) {
  const slots = [];
  const today = ymdIn(now, sc.tz);
  const days = sc.dates.length ? [...sc.dates].sort() : Array.from({ length: 366 }, (_, i) => ymdIn(new Date(now.getTime() + i * 86_400_000), sc.tz));
  for (const day of days) {
    if (day < today) continue;
    const end = zoned(day, sc.to, sc.tz);
    const before = slots.length;
    for (let t = zoned(day, sc.from, sc.tz); t < end && slots.length < count; t = new Date(t.getTime() + sc.every)) {
      if (t.getTime() + 60_000 >= now.getTime()) slots.push(t);
    }
    // Today's window is already open but its next slot has passed: start right away.
    if (day === today && slots.length === before && now < end && slots.length < count) slots.push(now);
    if (slots.length >= count) break;
  }
  return slots.sort((a, b) => a - b);
}

export function makeBatches(queue, sc, now = new Date()) {
  const size = sc.batchSize || queue.length || 1;
  const needed = Math.ceil(queue.length / size);
  const unlimited = !sc.dates.length && sc.from === '00:00' && sc.to === '23:59';
  const slots = unlimited ? Array.from({ length: needed }, (_, i) => new Date(now.getTime() + i * sc.every)) : batchSlots(sc, needed, now);
  const batches = slots.map((at, i) => ({ at, rows: queue.slice(i * size, (i + 1) * size) })).filter((b) => b.rows.length);
  const left = queue.length - batches.reduce((n, b) => n + b.rows.length, 0);
  return { batches, left };
}

// ---------------- copy to the Sent folder (IMAP APPEND) ----------------
// shortcut: a small IMAP client for LOGIN / LIST / APPEND only, so the project has a single dependency.
export async function imapAppend({ host, port = 993, user, pass, folder, raw, connect }) {
  const sock = connect ? connect() : tls.connect({ host, port, servername: host });
  let buf = '';
  const waiting = [];
  const pump = () => {
    while (waiting.length) {
      const m = buf.match(waiting[0].re);
      if (!m) return;
      const w = waiting.shift();
      const before = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      clearTimeout(w.timer);
      w.resolve({ line: m[0], before });
    }
  };
  sock.setEncoding('utf8');
  sock.on('data', (d) => { buf += d; pump(); });
  const failed = new Promise((_, reject) => sock.on('error', reject));
  const expect = (re) => Promise.race([failed, new Promise((resolve, reject) => {
    waiting.push({ re, resolve, timer: setTimeout(() => reject(new Error('IMAP server did not answer in 30s')), 30_000) });
    pump();
  })]);
  const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
  const tagged = async (tag, cmd) => {
    sock.write(`${tag} ${cmd}\r\n`);
    const r = await expect(new RegExp(`^${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`, 'm'));
    if (!/^\S+ OK/.test(r.line)) throw new Error(`IMAP ${cmd.split(' ')[0]} failed: ${r.line.trim()}`);
    return r;
  };
  try {
    await expect(/^\* OK[^\r\n]*\r\n/m);
    await tagged('a1', `LOGIN ${q(user)} ${q(pass)}`);
    let target = folder;
    if (!target) {
      const { before } = await tagged('a2', 'LIST "" "*"');
      const lines = before.split('\r\n').filter((l) => l.startsWith('* LIST'));
      const nameOf = (l) => { const m = l.match(/"([^"]*)"\s*$/) || l.match(/(\S+)\s*$/); return m ? m[1] : ''; };
      target = nameOf(lines.find((l) => /\\Sent\b/i.test(l)) || '') ||
        lines.map(nameOf).find((n) => /^(INBOX[./])?Sent( Items| Messages| Mail)?$/i.test(n)) || 'Sent';
    }
    sock.write(`a3 APPEND ${q(target)} (\\Seen) {${raw.length}}\r\n`);
    await expect(/^\+[^\r\n]*\r\n/m);
    sock.write(raw);
    sock.write('\r\n');
    const r = await expect(/^a3 (OK|NO|BAD)[^\r\n]*\r\n/m);
    if (!/^a3 OK/.test(r.line)) throw new Error(`could not save to "${target}": ${r.line.trim()}`);
    sock.write('a4 LOGOUT\r\n');
    return target;
  } finally {
    setTimeout(() => sock.destroy(), 500);
  }
}

// ---------------- main ----------------
async function main() {
  const args = process.argv.slice(2);
  const csvPath = args.find((a) => !a.startsWith('--') && !isEmail(a));
  if (!csvPath) throw new Error('Usage: node send.mjs recipients.csv [--test you@example.com | --send]');
  const mode = args.includes('--send') ? 'send' : args.includes('--test') ? 'test' : 'dry';
  const testTo = args[args.indexOf('--test') + 1];

  const env = readEnv();
  const cfg = readConfig(env);
  const sc = readSchedule(env);
  if (!cfg.subject) throw new Error('Set SUBJECT in .env');

  const alreadySent = new Set(existsSync(SENT_LOG) ? readFileSync(SENT_LOG, 'utf8').split('\n').map((l) => l.split(',')[1]?.toLowerCase()).filter(Boolean) : []);
  const rows = parseCsv(readFileSync(csvPath, 'utf8'));
  const { queue, skipped } = plan(rows, cfg, { alreadySent });

  // Load every template once and check that each placeholder has a value somewhere (CSV column, VAR_ or built-in).
  const templates = {};
  const known = new Set([...Object.keys(rows[0] || {}), ...Object.keys(cfg.vars), 'email', 'first_name', 'unsubscribe_url']);
  for (const name of new Set(queue.map((r) => r.template))) {
    const path = resolve(here, name);
    if (!existsSync(path)) throw new Error(`Template not found: ${name}`);
    templates[name] = readFileSync(path, 'utf8');
    const missing = placeholdersIn(templates[name] + cfg.subject).filter((p) => !known.has(p));
    if (missing.length) throw new Error(`${name} uses {{${missing.join('}}, {{')}}} but there is no such CSV column or VAR_ setting.`);
  }

  const byTemplate = queue.reduce((m, r) => ((m[r.template] = (m[r.template] || 0) + 1), m), {});
  console.log(`${rows.length} rows: ${queue.length} to send, ${skipped.length} skipped`);
  Object.entries(byTemplate).forEach(([t, n]) => console.log(`  ${n} x ${t}`));
  skipped.forEach((s) => console.log(`  skip ${s}`));

  const { batches, left } = makeBatches(queue, sc);
  console.log(`\nTimetable (${sc.tz}), at most ${sc.maxPerHour}/hour, one email every ${Math.round(sc.gapMs / 1000)}s inside a batch:`);
  batches.forEach((b, i) => console.log(`  batch ${i + 1}: ${fmt(b.at, sc.tz)}  ${b.rows.length} email${b.rows.length === 1 ? '' : 's'}  (about ${Math.ceil((b.rows.length * sc.gapMs) / 60000)} min)`));
  if (left) console.log(`  WARNING: ${left} email(s) don't fit in SEND_DATES / SEND_HOURS. Add a date, widen the hours or raise BATCH_SIZE.`);

  const build = (r) => {
    const html = fill(templates[r.template], r.values);
    return { html, text: toText(html), subject: fill(cfg.subject, r.values, { html: false }) };
  };

  if (mode === 'dry') {
    const out = join(here, 'preview');
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    for (const t of Object.keys(templates)) {
      queue.filter((r) => r.template === t).slice(0, 3).forEach((r, i) => {
        writeFileSync(join(out, `${basename(t, '.html')}-${i + 1}-${r.email}.html`), build(r).html);
      });
    }
    const cell = (v) => `"${String(v).replace(/"/g, '""')}"`;
    writeFileSync(join(here, 'plan.csv'), ['email,template,subject', ...queue.map((r) => [r.email, r.template, build(r).subject].map(cell).join(','))].join('\n'));
    console.log(`\nDry run only. Who gets what: plan.csv. Sample emails: preview/. Nothing was sent.`);
    return;
  }

  for (const [k, v] of Object.entries({ SMTP_HOST: cfg.smtp.host, SMTP_USER: cfg.smtp.user, SMTP_PASS: cfg.smtp.pass })) if (!v) throw new Error(`Set ${k} in .env`);
  if (cfg.saveToSent && !cfg.imap.host) throw new Error('SAVE_TO_SENT=yes needs IMAP_HOST in .env');
  if (mode === 'test' && !isEmail(testTo || '')) throw new Error('Give a test address: --test you@example.com');

  const nodemailer = createRequire(import.meta.url)('nodemailer');
  const transporter = nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, requireTLS: !cfg.smtp.secure,
    auth: { user: cfg.smtp.user, pass: cfg.smtp.pass },
  });
  await transporter.verify();
  // Build the message once, so the Sent copy is byte-for-byte what was delivered.
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });

  let warned = false;
  const sendOne = async (r, to, subjectPrefix = '') => {
    const { html, text, subject } = build(r);
    const { message } = await composer.sendMail({
      from: cfg.fromName ? { name: cfg.fromName, address: cfg.fromEmail } : cfg.fromEmail,
      replyTo: cfg.replyTo,
      to,
      subject: subjectPrefix + subject,
      html,
      text,
      headers: { 'List-Unsubscribe': `<mailto:${cfg.replyTo}?subject=Unsubscribe>` },
    });
    await transporter.sendMail({ envelope: { from: cfg.fromEmail, to }, raw: message });
    if (!cfg.saveToSent) return 'sent';
    try {
      return `sent, copy in ${await imapAppend({ host: cfg.imap.host, port: cfg.imap.port, user: cfg.smtp.user, pass: cfg.smtp.pass, folder: cfg.imap.folder, raw: message })}`;
    } catch (error) {
      // The email went out; only the Sent copy failed. Never stop a run for that.
      if (!warned) console.error(`  (could not save a copy in Sent: ${error.message}; set SENT_FOLDER or SAVE_TO_SENT=no)`);
      warned = true;
      return 'sent, no Sent copy';
    }
  };
  const stop = (r, error) => {
    // Any rejection (quota, auth, policy) stops the run: retrying into a provider block makes it worse.
    console.error(`STOPPED at ${r.email}: ${error.message}`);
    console.error('Nothing else was attempted. Re-run later: addresses in sent-log.csv are skipped. If this was a rate or quota error, wait at least an hour.');
    process.exitCode = 1;
  };
  const sleepUntil = (t) => new Promise((res) => setTimeout(res, Math.max(0, t - Date.now())));

  if (mode === 'test') {
    for (const t of Object.keys(templates)) {
      const r = queue.find((x) => x.template === t);
      try { console.log(`  ${t} -> ${testTo}: ${await sendOne(r, testTo, `[TEST ${basename(t, '.html')}] `)}`); } catch (error) { return stop(r, error); }
    }
    console.log(`Test emails sent to ${testTo}.`);
    return;
  }

  let done = 0;
  for (const [bi, batch] of batches.entries()) {
    if (batch.at > new Date()) {
      console.log(`Waiting for batch ${bi + 1} at ${fmt(batch.at, sc.tz)} (${sc.tz}). Leave this running.`);
      await sleepUntil(batch.at.getTime());
    }
    for (const [i, r] of batch.rows.entries()) {
      let result;
      try { result = await sendOne(r, r.email); } catch (error) { return stop(r, error); }
      appendFileSync(SENT_LOG, `${new Date().toISOString()},${r.email},${r.template}\n`);
      done++;
      console.log(`  batch ${bi + 1}: ${done}/${queue.length - left} ${r.email} (${result})`);
      if (i < batch.rows.length - 1) await sleepUntil(Date.now() + sc.gapMs);
    }
    // Keep the hourly cap across batches too.
    if (bi < batches.length - 1) await sleepUntil(Math.max(batches[bi + 1].at.getTime(), Date.now() + sc.gapMs));
  }
  console.log(left ? `Sent ${done}. ${left} didn't fit in the schedule; widen SEND_DATES / SEND_HOURS and run --send again.` : 'All done.');
}

if (basename(process.argv[1] || '') === 'send.mjs') {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
