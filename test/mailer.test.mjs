// Offline checks (no network, no mailbox): CSV parsing, placeholders, recipient planning, scheduling and the
// Sent-folder IMAP client against a fake server. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseCsv, fill, placeholdersIn, plan, toText, readSchedule, makeBatches, zoned, imapAppend } from '../send.mjs';

test('CSV: quotes, commas, newlines and header keys', () => {
  const rows = parseCsv('﻿Email,First Name,Company\r\na@x.co,Jane,"Doe, ""Inc"""\r\nb@x.co,Bob,"Line1\nLine2"\r\n,,\r\n');
  assert.deepEqual(rows, [
    { email: 'a@x.co', first_name: 'Jane', company: 'Doe, "Inc"' },
    { email: 'b@x.co', first_name: 'Bob', company: 'Line1\nLine2' },
  ]);
});

test('placeholders: escaped by default, |url encodes, |raw inserts as-is, unknown becomes empty', () => {
  const values = { company: 'A&B <Ltd>', ref: 'x y&z', html: '<b>hi</b>' };
  assert.equal(fill('{{company}}|{{ company }}|{{ref|url}}|{{html|raw}}|{{nope}}', values), 'A&amp;B &lt;Ltd&gt;|A&amp;B &lt;Ltd&gt;|x%20y%26z|<b>hi</b>|');
  assert.equal(fill('{{company}}', values, { html: false }), 'A&B <Ltd>');
  assert.deepEqual(placeholdersIn('{{a}} {{b|url}} {{a}}'), ['a', 'b']);
});

test('plan: skips bad, duplicate, already-sent and skip-marked rows; picks the template per row', () => {
  const cfg = { template: 'templates/default.html', templateColumn: 'template', replyTo: 'r@x.co', vars: { brand_name: 'Acme' } };
  const rows = parseCsv('email,name,template,skip\nA@x.co,jane doe,,\nnot-an-email,x,,\na@x.co,dup,,\nc@x.co,Cy,templates/follow-up.html,\nd@x.co,Di,,yes\ne@x.co,Ed,,\n');
  const { queue, skipped } = plan(rows, cfg, { alreadySent: new Set(['e@x.co']) });
  assert.deepEqual(queue.map((r) => [r.email, r.template, r.values.first_name]), [
    ['a@x.co', 'templates/default.html', 'Jane'],
    ['c@x.co', 'templates/follow-up.html', 'Cy'],
  ]);
  assert.equal(queue[0].values.brand_name, 'Acme');
  assert.equal(queue[0].values.unsubscribe_url, 'mailto:r@x.co?subject=Unsubscribe');
  assert.equal(skipped.length, 4);
});

test('plain-text part keeps link targets and decodes entities', () => {
  assert.equal(toText('<p>Hi &amp; welcome&rsquo;s</p><a href="https://x.co/?a=1&amp;b=2">Book &rarr;</a>'), "Hi & welcome's\nBook -> (https://x.co/?a=1&b=2)");
});

test('schedule: batches land inside SEND_DATES / SEND_HOURS in the given time zone, overflow is reported', () => {
  const sc = readSchedule({ BATCH_SIZE: '2', BATCH_EVERY: '3h', SEND_DATES: '2030-01-02,2030-01-03', SEND_HOURS: '09:00-15:00', TIMEZONE: 'Asia/Dubai' });
  const queue = Array.from({ length: 9 }, (_, i) => ({ email: `p${i}@x.co` }));
  const { batches, left } = makeBatches(queue, sc, new Date('2030-01-01T00:00:00Z'));
  // 09:00 and 12:00 each day (15:00 is the end of the window), 2 per batch -> 8 fit, 1 left over.
  assert.deepEqual(batches.map((b) => [b.at.toISOString(), b.rows.length]), [
    ['2030-01-02T05:00:00.000Z', 2], ['2030-01-02T08:00:00.000Z', 2],
    ['2030-01-03T05:00:00.000Z', 2], ['2030-01-03T08:00:00.000Z', 2],
  ]);
  assert.equal(left, 1);
  assert.equal(zoned('2030-07-01', '09:00', 'Europe/London').toISOString(), '2030-07-01T08:00:00.000Z'); // BST
});

test('schedule: rejects bad values with a clear message', () => {
  assert.throws(() => readSchedule({ BATCH_EVERY: 'every 5 hours' }), /isn't a duration/);
  assert.throws(() => readSchedule({ SEND_DATES: '7 Dec' }), /YYYY-MM-DD/);
  assert.throws(() => readSchedule({ SEND_HOURS: '9am-5pm' }), /09:00-18:00/);
  assert.throws(() => readSchedule({ TIMEZONE: 'Nowhere' }), /isn't a time zone/);
});

test('Sent folder: finds the \\Sent folder, appends the exact message, reports a bad login', async () => {
  let received = '';
  const server = net.createServer((s) => {
    s.write('* OK ready\r\n');
    let buf = '', literal = 0;
    const takeLiteral = () => { if (literal && buf.length >= literal + 2) { received = buf.slice(0, literal); buf = ''; literal = 0; s.write('a3 OK appended\r\n'); } };
    s.on('data', (d) => {
      buf += d.toString();
      if (literal) return takeLiteral();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (line.startsWith('a1 LOGIN')) s.write(line.includes('"me@x.co" "p\\"ss"') ? 'a1 OK\r\n' : 'a1 NO bad login\r\n');
        else if (line.startsWith('a2 LIST')) s.write('* LIST () "/" "INBOX"\r\n* LIST (\\Sent) "/" "Sent Items"\r\na2 OK\r\n');
        else if (line.startsWith('a3 APPEND')) { assert.match(line, /^a3 APPEND "Sent Items" \(\\Seen\) \{\d+\}$/); literal = Number(line.match(/\{(\d+)\}/)[1]); s.write('+ go\r\n'); takeLiteral(); }
        else if (line.startsWith('a4 LOGOUT')) { s.end('a4 OK\r\n'); }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const connect = () => net.connect(server.address().port, '127.0.0.1');
  const raw = Buffer.from('Subject: hi\r\n\r\nbody\r\n');
  assert.equal(await imapAppend({ user: 'me@x.co', pass: 'p"ss', raw, connect }), 'Sent Items');
  assert.equal(received, raw.toString());
  await assert.rejects(imapAppend({ user: 'me@x.co', pass: 'wrong', raw, connect }), /LOGIN failed/);
  server.close();
});
