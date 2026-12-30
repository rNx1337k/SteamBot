# Security

SteamBot holds the keys to your Steam accounts. This page says what is protected, how, and what is **not**.

## What is stored, and where

| File | Content | Protection |
|---|---|---|
| `.env` | Telegram bot token, authorized users, `BACKUP_PASSWORD` | plain text, mode 600 |
| `accounts.json`, and its copies `.bak` and `.damaged` | Steam passwords and shared secrets | plain text, mode 600 |
| `data/tokens/*.token` | Steam sessions: they work without a password or a code, for months | plain text, mode 600 |
| `data/machineAuthToken.*.txt` | lets an account skip the e-mail code | plain text |
| `data/backups/*.sbk` | copies of `.env`, `accounts.json`, `boosting.json`, the settings and the sessions | encrypted |
| `data/backup.key` | key of the backups, when there is no `BACKUP_PASSWORD` | plain text, mode 600 |
| `data/chat.json`, `data/events.json` | the last messages and events, with secrets masked | mode 600 |

None of these files is ever committed to git.

### Why are the passwords not encrypted?

The bot has to log in on its own after a power cut, so it must be able to read them without anybody typing a key.
Any key would have to be on the same SD card, next to the data. That would look safer without being safer.
What protects these files is their permissions: only the user of the bot and root can read them.

So, whoever has one of these has your accounts:

- the SD card, or an image of it;
- a login on the Pi as the user of the bot, or as root;
- control over the GitHub repository the Pi updates from (see below).

Use a strong password or a key for SSH, don't expose the Pi to the internet, and don't share images of the card.

## Backups

`data/backups` keeps the last five. They use AES-256-GCM with a key made by scrypt, so a changed or damaged file is refused.
A restore checks everything first, and keeps the files it replaces in a new backup.

There are two kinds of key:

- **Automatic key** (default): `data/backup.key`, made by the bot. **It is on the same card as the backups.**
  It protects a backup file that you copy somewhere else *without* the key. It does not protect against somebody who has the card,
  and if the card dies, so does the key: copy `data/backup.key` to a safe place too.
- **Your own password**: `BACKUP_PASSWORD=...` in `.env`. You can restore on a new card with just the backup file and the password.
  Use a long one, because a copied file can be attacked offline. It is also in `.env`, so it doesn't protect against somebody who has the card either.

Changing the password doesn't change older backups: they still open only with the old one.

A backup on the same card does not survive the death of the card. Copy one to another machine now and then:

```bash
node tools/backup.js create
scp pi@raspberrypi:SteamBot/data/backups/steambot-*.sbk .
```

To restore, also on a fresh install:

```bash
sudo systemctl stop steambot
node tools/backup.js verify  <file>
node tools/backup.js restore <file>
sudo systemctl start steambot
```

Backups are never sent through Telegram.

## Deleting an account from the bot

`/removeaccount` also deletes its session and every local backup that may contain it, and makes a new backup without it. Two things it can't do:

- **Erase the card.** SD cards write to a new place and keep the old data for a while, so a deleted file may be recovered
  with special tools. Destroy a card before throwing it away.
- **Reach copies you made** on other machines, or end the session at Steam.

If a card, a copy or a password got out: change the Steam password, and also use
*Steam → Settings → Security → Deauthorize all devices*. For the bot token, use `/revoke` in @BotFather.

## Telegram

- Everybody can write to a bot, but only the IDs in `AUTHORIZED_USERS` control it. IDs in `VIEWER_USERS` can only look.
- Use the IDs of people. With the ID of a **group**, every member of it controls your accounts.
- Messages to a bot are **not** end-to-end encrypted: Telegram can read them. `/addaccount`, `/secret` and `/setpassword` messages are deleted
  right after they are read, but they did go through Telegram. To avoid that, edit `accounts.json` over SSH and restart the bot.
- Whoever has your Telegram account controls the bot: turn on two-step verification in Telegram.
- A `shared_secret` makes the codes automatic, but then the Pi holds both the password and the second factor.
  Without it, a stolen password alone is not enough.

## The home dashboard

Any program that runs as the user of the bot can put commands in `data/inbox`, and they run with full rights.
That user can already read every password, so this gives nothing new, but don't let a web page write there without a login.
Commands with secrets are refused there.

## Updates

The Pi installs what is on the `main` branch, on its own. It skips versions that failed the automatic tests on GitHub
(if GitHub can't say, only the checks on the Pi itself are used), but tests don't recognize bad intentions: whoever can push to the repository can run code on your Pi.
Turn on two-factor authentication on GitHub. If you don't want this, turn it off: `sudo systemctl disable --now steambot-update.timer`.
The versions of all libraries, and their checksums, are fixed in `package-lock.json`.

`npm audit` reports some moderate problems in `request`, `qs`, `tough-cookie` and `uuid`. They come from an old package that
the Telegram library lists but the bot never loads: it uses the maintained `@cypress/request` instead.

## Reporting a problem

Please don't open a public issue. Use **Security → Report a vulnerability** on the GitHub page of the project,
and never include real tokens, passwords or files from `data/`.
