# WhatsApp Group Agent

A personal agent that sits in your WhatsApp groups, stores every message and event in a local
SQLite database, and answers your questions from that data. It can also reply in groups — by
rules you set — either as drafts sent to you, or on its own.

Everything runs on your laptop. Nothing is installed on your phone: linking is exactly like
WhatsApp Web (Settings → Linked devices), and you can unlink it any time.

---

## 1. What you need

| Thing | Notes |
|---|---|
| Node.js 20 or newer | Free, from https://nodejs.org (pick the **LTS** build) |
| A laptop that stays awake | The agent only reads and replies while it is running |
| An LLM API key | Sarvam (recommended for Hindi/Hinglish) or any OpenAI-compatible key |
| ~200 MB disk | The database grows by roughly 1 MB per 10,000 messages |

No compiler, no Docker, no Postgres, no server setup. SQLite is built into the project as
WebAssembly, so `npm install` never has to build anything.

---

## 2. Install (one time)

**Windows**

1. Install Node.js LTS from https://nodejs.org (the `.msi` installer).
2. Unzip this folder somewhere permanent, e.g. `C:\Users\You\wa-agent`.
3. Double-click **`start.bat`**. It installs dependencies, creates `.env`, and opens it in Notepad.

**macOS**

```bash
cd ~/Downloads/wa-agent      # wherever you unzipped it
./start.sh
```

If macOS refuses to run it: `chmod +x start.sh` first.

**Linux**

```bash
cd ~/wa-agent
./start.sh
```

### Add your API key

Open `.env` and fill in:

```
LLM_API_KEY=your_key_here
OWNER_NUMBER=9198XXXXXXXX      # your own number, country code, digits only
```

Get the Sarvam key at https://dashboard.sarvam.ai → API keys. Any OpenAI-compatible endpoint
also works — change `LLM_BASE_URL` and `LLM_MODEL` to match.

Run `start.bat` / `./start.sh` again.

---

## 3. Link WhatsApp

On first run the terminal prints a QR code.

1. On your phone: **WhatsApp → Settings → Linked devices → Link a device**
2. Point the phone at the QR code.

That's it — your phone is untouched, WhatsApp keeps working normally, and the agent appears
as a linked device. The session is saved in `data/auth/`, so you only scan once.

To revoke access later: WhatsApp → Linked devices → tap the device → **Log out**.

---

## 4. The three modes

Set `BOT_MODE` in `.env` (or `mode` in `config/rules.json`):

| Mode | What happens | When to use |
|---|---|---|
| `log` | Stores every message and extracts events. **Never replies.** | Week 1. Always start here. |
| `draft` | Writes a suggested reply and sends it to **your own number** as a DM. Never posts to the group. | Week 2. Tune the persona on real cases. |
| `auto` | Replies in the group by itself, when the rules allow. | Week 3+, after drafts look right. |

---

## 5. Commands

```bash
npm start                      # run the agent (same as start.bat / ./start.sh)
npm run ask -- "meeting kab hai?"     # ask a question from stored data
npm run events                 # list everything the agent extracted
npm run events -- payment      # only one kind: meeting, deadline, payment, task, decision, poll
npm run extract                # backfill events for messages stored earlier
npm run demo                   # seed 8 sample messages to try the Q&A offline
npm run ask -- --stats         # database counts
npm test                       # self-check, 16 assertions
```

Ask questions in English, Hindi or Hinglish — retrieval handles all three.

---

## 6. Your reply criteria

Everything lives in `config/rules.json`. Edit it and restart.

```json
{
  "mode": "log",
  "persona": "You are replying on behalf of Vikash Sharma ...",
  "language": "auto",
  "triggers": {
    "mention": true,          // reply when someone @mentions the linked number
    "directMessage": true,    // reply to DMs
    "questionMark": true,     // reply to messages ending in "?"
    "keywords": ["price", "kitna", "kab"]   // add your own
  },
  "guards": {
    "allowedGroups": ["all"],           // or ["Family", "120363...@g.us"]
    "blockedSenders": [],               // phone numbers to never answer
    "cooldownSecondsPerGroup": 120,     // min gap between two replies in one group
    "maxRepliesPerHour": 20,            // hard ceiling per group
    "minChars": 6,
    "skipForwarded": true,
    "ownerOnlyDm": true,
    "quietHours": { "start": "23:00", "end": "07:00" }
  },
  "extraction": { "enabled": true, "minChars": 12 }
}
```

Guards are checked before triggers. A message is only answered when it passes every guard
**and** matches at least one trigger.

---

## 7. Where the data goes

One file: `data/agent.db` (SQLite). Open it with DB Browser for SQLite if you want to look.

| Table | Contents |
|---|---|
| `messages` | Every message: group, sender, time, text, whether it was yours |
| `events` | Extracted events: meeting / deadline / payment / task / decision / poll, with who, when, due date, amount, status |
| `drafts` | Suggested replies from draft mode |
| `replies` | Everything the agent actually sent, used for cooldown and rate limits |
| `messages_fts` | Full-text index for search (works with Devanagari) |

Back up the whole `data/` folder. Delete it to start fresh (you will re-scan the QR).

---

## 8. Troubleshooting

**QR code does not appear** — terminal window too small; widen it and restart.

**"Connection closed (code 401)"** — you logged out from the phone. Delete `data/auth/` and restart to re-pair.

**No events extracted** — check `LLM_API_KEY` in `.env`, then `npm run extract`.

**It never replies** — run in `draft` mode first and watch the terminal. Each message prints the
reason it was skipped (`no trigger matched`, `cooldown`, `quiet hours`, …).

**`npm install` fails** — you are probably on an old Node. `node -v` must show v20 or higher.

---

## 9. Limits worth knowing

- **It only runs while the laptop is awake.** Sleep, lid closed, or terminal closed = offline.
  For 24×7, move the same folder to a small VPS later; nothing in the code changes.
- **This uses an unofficial WhatsApp connection.** It links as a normal device, which is what
  makes group reading possible, but it is not a sanctioned business API. WhatsApp can restrict
  or ban the number. Keep volume low, keep replies human-paced, do not use it for bulk messages.
  If you ever need the official route, that is Meta's Cloud API — but it cannot join your
  existing groups, only create its own with 8 participants.
- **Privacy.** You are storing other people's messages and phone numbers. Tell the group a bot
  records it, keep only what you need, and remember India's DPDP Act, 2023 applies to personal
  data you hold.
- **The model can be wrong.** In `auto` mode it speaks as you. Start with `draft`.

---

## 10. Project layout

```
wa-agent/
├── start.bat / start.sh     one-click launcher
├── .env.example             config template (copy to .env)
├── config/rules.json        your reply criteria
├── src/
│   ├── index.js             entry point, wires everything
│   ├── whatsapp.js          Baileys connection, QR, message parsing
│   ├── pipeline.js          store → extract → decide → reply
│   ├── rules.js             triggers, guards, quiet hours, cooldown
│   ├── llm.js               Sarvam / OpenAI-compatible client + prompts
│   ├── db.js                SQLite schema, inserts, full-text search
│   ├── ask.js               Q&A CLI
│   ├── extract.js           backfill events
│   └── seed-demo.js         sample data
└── test/smoke.test.js       16 assertions, no network needed
```
