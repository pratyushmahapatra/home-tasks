# Home Tasks

A self-hosted household task PWA for two people: recurring chores, renewals (bills/subscriptions
that surface a few days before they're due), one-off todos, a shared shopping list grouped by
store, and a shared wishlist with price tags. Installable as a home-screen PWA. One shared
password gates the whole app (each device logs in once, via an HttpOnly cookie).

## Features

- Chores/renewals/todos with due dates, per-person or shared assignment
- Recurrence (day/week/month/year), auto-rolls forward on completion
- Renewals surface N days before due (`leadDays`) so you don't miss a deadline
- Undo (pops the last completion) and "correct who actually did this" (edits history without
  touching due dates)
- Shopping list grouped by store, with bulk-clear of checked-off items
- Shared wishlist with cost + link, optionally attributed to one person
- Notes: free-form shared notes (tap to expand, edit or delete; shows who added and last edited) alongside the open chores
- `/api/digest` endpoint for wiring up a morning-summary bot/automation
- Zero npm dependencies — one Node.js file, JSON file storage, installable PWA frontend

## Important: hosting

**This is a Node.js server, not a static site — GitHub Pages cannot run it.** Push this repo to
GitHub for source control, then deploy it to a host that runs a persistent Node process:

- [Render](https://render.com), [Railway](https://railway.app), or [Fly.io](https://fly.io) (set `BIND_HOST=0.0.0.0` and `PORT` to the port the platform assigns — the app binds `127.0.0.1` by default)
- Your own VPS, Raspberry Pi or home server running Node 18+ under systemd (below)
- Any host that runs `node app.js`, lets you set environment variables, and gives you a
  **persistent disk** for `data/` — that's your task list, shopping list, and wishlist. Losing
  that directory on redeploy loses everything in it.

No containers are needed. A minimal systemd unit (`/etc/systemd/system/home-tasks.service`). The service user must be able to write the `data/` folder:

```ini
[Unit]
Description=Home Tasks
After=network.target

[Service]
User=tasks
WorkingDirectory=/opt/home-tasks
EnvironmentFile=/etc/home-tasks.env
ExecStart=/usr/bin/node app.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Put HTTPS in front with a reverse proxy (nginx works too; a complete Caddyfile is below).

```
tasks.example.com {
    reverse_proxy localhost:8080
}
```

The login cookie is marked `Secure`, so the app must be reached over HTTPS (localhost is fine for testing).
Do not expose the plain-http port to the internet. The app listens on `127.0.0.1` by default (`BIND_HOST`), so only a reverse proxy on the same machine can reach it. Set `TRUST_PROXY_HEADER=x-forwarded-for` (only if your proxy sets/overwrites that header) so login lockout is per visitor.

## Setup

1. `npm install` (from this app's folder; no-op today — zero dependencies, kept for convention)
2. `cp .env.example .env` and set `HT_PASSWORD` — **the app refuses to start without one** (plain, or a `node sec.js hash '<passphrase>'` string)
3. Optionally set `PERSON1_NAME`/`PERSON1_EMOJI`/`PERSON2_NAME`/`PERSON2_EMOJI` to personalize the
   two household members (only takes effect on first boot, before `data/store.json` exists —
   after that, edit profiles directly in the store file)
4. `npm run start:env` (Node 20.6+ reads `.env` for you; otherwise export the variables or use a systemd `EnvironmentFile`), then open `http://localhost:8080` (or whatever `PORT`/`BASE_PATH` you set; RunCoach also defaults to port 8080, so change one if both run on the same machine)

This app is built for exactly two people sharing a household — the assignment/history model is
binary (person A, person B, or both) by design, not a general multi-user task tracker.

## Security

Run `node scripts/security-check.js` before every commit — it scans for hardcoded secrets, private
IP addresses, and personal hosting details, and fails the build if it finds any. It also runs
automatically in CI on every push, via `.github/workflows/security-check.yml`, when this folder is its own repository.

Login is throttled per client (5 wrong passwords lock that client out for 15 minutes), sessions are random tokens stored hashed on the server and expire after 30 idle days, and every page is served with anti-framing headers. The password is shared by both people, so make it long. To sign every device out (also do this after changing `HT_PASSWORD`), stop the app and delete `data/sessions.json`.

`.gitignore` excludes `.env` and `data/` (your real household data, including the session store) — don't force-add them.

## License

MIT — do whatever you want with it.
