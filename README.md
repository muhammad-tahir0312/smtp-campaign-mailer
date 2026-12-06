# smtp-campaign-mailer

Send personalised HTML emails to a list of people from a CSV, through **your own mailbox** on any SMTP provider. It's a small mail merge you run yourself:

- **No third-party email service.** Emails go out from your normal mailbox.
- **Personalised:** any CSV column becomes a `{{placeholder}}` in the email and the subject.
- **Several templates:** pick a different email per row, e.g. a first contact and a follow-up.
- **Scheduled:** send in batches on chosen days and hours, in any time zone.
- **Rate limited:** never faster than your provider allows, so your mailbox doesn't get blocked.
- **Safe to stop and resume:** everyone sent to is logged, so nobody gets the email twice.
- **Dry run and test mode:** see exactly who gets what, and send yourself samples, before anything real goes out.
- **Copy in your Sent folder** (optional): saves each email over IMAP, for hosts that don't do it themselves.
- **Ready-made responsive templates:** light and dark mode, phone-friendly, Outlook-safe buttons, and still readable when a mail app strips styles.
- **Plain-text version** generated automatically, plus a `List-Unsubscribe` header.

One dependency ([nodemailer](https://nodemailer.com)). Node.js 20 or newer.

| Desktop | Phone, dark mode |
|---|---|
| ![Example email on desktop](docs/preview-desktop.png) | ![Example email on a phone in dark mode](docs/preview-phone-dark.png) |

---

## Quick start

```bash
git clone https://github.com/muhammad-tahir0312/smtp-campaign-mailer.git
cd smtp-campaign-mailer
npm install
cp .env.example .env                       # then fill in your mailbox details
cp recipients.example.csv recipients.csv   # then put your own people in it
node send.mjs recipients.csv               # dry run: checks everything, sends nothing
```

Then:

```bash
node send.mjs recipients.csv --test you@example.com   # one email per template, to you
node send.mjs recipients.csv --send                   # the real thing
```

On Windows, use `copy` instead of `cp`.

---

## 1. Settings (`.env`)

Copy `.env.example` to `.env` and fill it in. `.env` holds your password, and `.gitignore` already keeps it out of git. Never share it.

### Mailbox

| Setting | Example | Notes |
|---|---|---|
| `SMTP_HOST` | `smtp.example.com` | Your provider's outgoing mail server |
| `SMTP_PORT` | `587` | `587` (STARTTLS) for most providers, `465` for TLS from the start |
| `SMTP_USER` | `you@example.com` | Usually your full email address |
| `SMTP_PASS` | | Your password or app password |
| `FROM_NAME` | `Your Company` | The name people see |
| `FROM_EMAIL` | `you@example.com` | Defaults to `SMTP_USER` |
| `REPLY_TO` | `hello@example.com` | Where replies and unsubscribe requests go |
| `SUBJECT` | `{{first_name}}, a quick note` | Placeholders work here too |

**Common providers:**

| Provider | `SMTP_HOST` | Port | Notes |
|---|---|---|---|
| Gmail / Google Workspace | `smtp.gmail.com` | 587 | Needs an [app password](https://support.google.com/accounts/answer/185833). Gmail already saves sent mail, so leave `SAVE_TO_SENT=no`. |
| Outlook.com / Microsoft 365 | `smtp.office365.com` | 587 | SMTP AUTH must be enabled for the mailbox |
| Zoho Mail | `smtp.zoho.com` | 587 | |
| DreamHost | `smtp.dreamhost.com` | 587 | About 100 recipients an hour. Turn on `SAVE_TO_SENT` (IMAP `imap.dreamhost.com`) |
| cPanel / shared hosting | `mail.yourdomain.com` | 587 or 465 | Check your host's hourly limit. Usually needs `SAVE_TO_SENT` |
| Amazon SES (SMTP) | `email-smtp.<region>.amazonaws.com` | 587 | High volume. Use SES SMTP credentials |

### Templates
| Setting | Example | Notes |
|---|---|---|
| `TEMPLATE` | `templates/default.html` | Default template, relative to this folder |
| `TEMPLATE_COLUMN` | `template` | Optional CSV column naming a different template per row. An empty cell uses `TEMPLATE` |
| `VAR_<NAME>` | `VAR_BRAND_NAME=Your Company` | A value shared by every email; becomes `{{brand_name}}` |

### Schedule
| Setting | Example | Meaning |
|---|---|---|
| `BATCH_SIZE` | `50` | Emails per batch (`0` = everyone in one batch) |
| `BATCH_EVERY` | `1h` | Gap between batch starts: `30m`, `1h`, `5h` … |
| `SEND_DATES` | `2030-03-02,2030-03-03` | Only these days (empty = start now) |
| `SEND_HOURS` | `09:00-17:00` | Only start batches inside these hours each day |
| `TIMEZONE` | `Europe/London` | Time zone for the dates and hours ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones)) |
| `MAX_PER_HOUR` | `60` | Never sends faster than this. Keep it **below your provider's limit** |

**Examples:**

- **5 emails every 5 hours on two days, office hours only:**
  ```
  BATCH_SIZE=5
  BATCH_EVERY=5h
  SEND_DATES=2030-03-02,2030-03-03
  SEND_HOURS=09:00-17:00
  TIMEZONE=Asia/Dubai
  ```
- **50 an hour, starting now:** `BATCH_SIZE=50`, `BATCH_EVERY=1h`, and leave `SEND_DATES` and `SEND_HOURS` empty.

Inside a batch, emails are spaced evenly so you never exceed `MAX_PER_HOUR` (60/hour means one a minute). The **dry run prints the full timetable**, and warns you if not everyone fits in the days and hours you chose.

### Copy in your Sent folder
Sending over SMTP doesn't put a copy in your Sent folder on most hosts. Gmail and Outlook.com are the exceptions: they already do it.

| Setting | Example | Notes |
|---|---|---|
| `SAVE_TO_SENT` | `yes` | Saves the exact delivered message to Sent over IMAP |
| `IMAP_HOST` | `imap.example.com` | Required when `SAVE_TO_SENT=yes` |
| `IMAP_PORT` | `993` | |
| `SENT_FOLDER` | `Sent` | Leave empty: the script finds the folder the server marks as Sent |

If saving a copy fails, the email has still been sent. The script warns once and carries on.

---

## 2. Recipients (`recipients.csv`)

Any spreadsheet exported as CSV works. The only required column is **`email`**. Headers are turned into placeholder names automatically: `First Name` → `{{first_name}}`, `Company` → `{{company}}`.

| Column | Required | Purpose |
|---|---|---|
| `email` | yes | Recipient address. Invalid and duplicate addresses are skipped |
| `first_name` or `name` | no | `{{first_name}}`. If there's only `name`, its first word is used; if neither, "there" |
| `template` (or your `TEMPLATE_COLUMN`) | no | Which template this person gets |
| `skip` | no | `yes` to leave this row out |
| anything else | no | Becomes a placeholder, e.g. `company`, `cta_url`, `city` |

See `recipients.example.csv`.

---

## 3. Templates

Templates are plain HTML files in `templates/`. Two examples are included, `default.html` and `follow-up.html`. Edit their wording and colours, or bring your own HTML.

**Placeholders:**

| Write | Gets |
|---|---|
| `{{company}}` | The value, HTML-escaped (safe for text) |
| `{{company\|url}}` | The value, URL-encoded (for use inside links: `?ref={{company\|url}}`) |
| `{{company\|raw}}` | The value, inserted as-is (only for trusted HTML) |

**Built-in values:**

- `{{email}}`
- `{{first_name}}`
- `{{unsubscribe_url}}`: a `mailto:` to `REPLY_TO` with the subject "Unsubscribe"

**Checks:** if a template uses a placeholder that isn't a CSV column, a `VAR_` setting or a built-in, the script stops before sending and tells you which one, so nobody gets "Hi ," by mistake.

**Tips for email HTML:**

- Use tables and inline styles. The examples show the patterns.
- Host images on a public HTTPS URL. Mail apps don't load local files.
- Keep it short, with one clear button.

---

## 4. Sending

1. **Dry run:** `node send.mjs recipients.csv`
   - Prints how many people get each template, who is skipped and why, and the timetable.
   - Writes `plan.csv` (who gets what, with their final subject line) and `preview/` (sample emails to open in a browser).
2. **Test:** `node send.mjs recipients.csv --test you@example.com`
   - Sends one email per template to you, subject prefixed with `[TEST …]`.
   - Check it on your phone and computer, and click the links.
3. **Send:** `node send.mjs recipients.csv --send`
   - Follows the schedule. **Keep the computer on and online** until it prints "All done".
   - Each successful send is written to `sent-log.csv`.
   - If anything stops it, run the same command again: addresses already in `sent-log.csv` are skipped.
   - If the provider rejects a message (wrong password, rate or quota limit), it **stops immediately** rather than retrying into a block. Wait before trying again.

---

## 5. Good practice

- **Only email people who expect to hear from you,** and include a working unsubscribe link (the templates do). Don't email anyone again who asks to unsubscribe.
- **Send from a domain with SPF and DKIM set up** for your provider, or messages are likely to land in spam.
- **Start slowly.** Keep `MAX_PER_HOUR` well under your provider's limit; going over can get the mailbox blocked.
- **Keep data private.** `.gitignore` excludes `.env`, every CSV except the example, `sent-log.csv`, `plan.csv` and `preview/`. Keep it that way.

---

## 6. Development

```bash
npm test    # offline tests: CSV parsing, placeholders, planning, scheduling, the IMAP client (against a fake server)
```

`send.mjs` exports its building blocks (`parseCsv`, `fill`, `plan`, `makeBatches`, `imapAppend` …) so you can reuse them.

## License

[MIT](LICENSE)
