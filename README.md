<div align="center">

<img src="docs/banner.svg" alt="SteamBot" width="100%">

<br>

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-Zero%20W-C51A4A?style=for-the-badge&logo=raspberrypi&logoColor=white)
![Steam](https://img.shields.io/badge/Steam-Hour%20Booster-000000?style=for-the-badge&logo=steam&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)
![CI](https://img.shields.io/github/actions/workflow/status/rNx1337k/SteamBot/ci.yml?branch=main&style=for-the-badge&label=CI)
[![Release](https://img.shields.io/github/v/release/rNx1337k/SteamBot?style=for-the-badge&color=66c0f4)](https://github.com/rNx1337k/SteamBot/releases/latest)

**Set it up once and forget about it.**<br>
SteamBot logs into your accounts, idles your games, recovers from network drops and updates itself.<br>
You only open Telegram when you want to check on it.

**[Install](#-quick-install)** · **[Commands](#-telegram-commands)** · **[Updates](#-auto-updates)** · **[Problems?](#-something-is-wrong)** · **[Changelog](CHANGELOG.md)**

</div>

---

## 📸 Preview

<table>
<tr>
<td width="45%" align="center">
<img src="docs/telegram.svg" alt="The SteamBot control panel in Telegram, with buttons for accounts, statistics, health, settings and backups" width="340">
</td>
<td width="55%" valign="top">

### Everything from your phone

- 🎛️ `/dashboard` opens a control panel with **buttons**
- 🩺 `/health` checks the bot, the accounts and the Pi
- 🎮 Add or remove games and accounts remotely
- ⏱️ `/statistics` shows the hours gained today, in 7 and in 30 days
- 🔐 Steam Guard codes requested only when needed
- 🆕 Notifies you when it updates itself

</td>
</tr>
</table>

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🚀 Idling
- **32 games at the same time** on each account
- Up to 200 in the list: **priorities** and **rotation** share the slots
- **Multiple accounts** at the same time
- Custom *"playing: ..."* title
- Profile status: online, away, invisible...

</td>
<td width="50%" valign="top">

### 📱 Telegram control
- Full control from your phone, with **buttons** or commands
- **Total hours** and hours gained per day
- Alerts you can choose, **quiet hours** and a daily report
- Health check, events and logs in the chat
- Only answers **authorized users**, with optional read-only access

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🔐 Steam Guard
- **Saved sessions**: restarts never ask for a code
- **Automatic codes** with a `shared_secret`
- Codes requested over Telegram when needed
- Stops after repeated wrong codes (no account lockouts)

</td>
<td width="50%" valign="top">

### 🛡️ Reliability
- **Auto-reconnect** and dead-connection detection
- **Encrypted backups** every week and before each update
- **Hardware watchdog** reboots the Pi if it freezes
- SD-card-safe file writes (no corruption on power loss)
- **Auto-updates** from GitHub that undo themselves if the new version keeps crashing

</td>
</tr>
</table>

---

## ⚙️ How it works

<div align="center">
<img src="docs/how-it-works.svg" alt="How SteamBot works" width="100%">
</div>

---

## ⚡ Quick install

> Made for a **Raspberry Pi Zero W** running Raspberry Pi OS Lite (32-bit). Also for 64-bit Raspberry Pi OS and other Debian-based Linux machines with systemd.<br>
> Needs Node.js 18 or newer, which the installer gets for you on Raspberry Pi OS Bookworm or later, Debian 12+ and Ubuntu 24.04+.

**Before you start**, have these two ready (both are free and take a minute on Telegram):
- a **bot token**: open [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token
- your **user ID**: send any message to [@userinfobot](https://t.me/userinfobot) and copy the `Id` number

**1. Clone the project**
```bash
sudo apt install -y git
git clone https://github.com/rNx1337k/SteamBot.git && cd SteamBot
```

**2. Run the installer**
```bash
sudo bash install.sh
```

The setup wizard asks for everything it needs:

```
==> Setup
   Telegram bot token: open @BotFather on Telegram → /newbot (or /mybots → API Token).
   Bot token:            (hidden while you type)
   Your Telegram user ID: send any message to @userinfobot and copy the Id number.
   Telegram ID(s): 123456789
   ✅ .env created
   Steam accounts: you can add them now, or later from Telegram with /addaccount.
   Add a Steam account now? [y/N] y
     Steam username: account1
     Steam password:     (hidden while you type)
     Game IDs to idle, separated by spaces [730]: 730 440
     ✅ account1 added
   Add a Steam account now? [y/N] n
   ✅ accounts.json created
```

At the end it waits for the bot and tells you if it is really running.

**3. Done!** Open your bot on Telegram and press **Start**. 🎉

> Something went wrong halfway? Run it again: it only asks for what is missing.

<details>
<summary>Prefer to write the config files by hand?</summary>

`.env`
```env
TELEGRAM_TOKEN=token_from_@BotFather
AUTHORIZED_USERS=your_id_from_@userinfobot
```

`accounts.json`
```json
{
  "accounts": [
    { "username": "account1", "password": "password1", "games": [730, 440] }
  ]
}
```
If both files exist, the installer skips the wizard.

Optional lines in `.env`:
```env
VIEWER_USERS=ids_that_can_only_look
BACKUP_PASSWORD=a_long_password_for_the_backups
```

</details>

---

## 💬 Telegram commands

Send `/dashboard` and use the buttons, or type. Tap a group to open it. The full guide is in **[docs/COMMANDS.md](docs/COMMANDS.md)**.

<details open>
<summary><b>📊 Status</b></summary>

| Command | Description |
|---|---|
| `/dashboard` | Control panel with buttons |
| `/status` | State of each account, RAM and uptime |
| `/accounts` · `/account <account>` | Accounts, with buttons |
| `/hours [account\|all]` | Total hours on each game |
| `/statistics [account]` | Hours gained today, in 7 and in 30 days |
| `/listgames` · `/games [account]` | Games on each account |
| `/health` | Check of the bot, the accounts and the Pi |
| `/events` · `/logs [errors]` | What happened lately |

</details>

<details>
<summary><b>🎮 Idling</b></summary>

| Command | Description |
|---|---|
| `/start <account\|all>` | Start idling |
| `/stop <account\|all>` | Stop idling |
| `/addgame <account> <id...>` | Add games (e.g. `/addgame account1 730 440`) |
| `/removegame <account> <id...>` | Remove games |
| `/fillgames <account\|all>` | Fill every free slot (up to 32) with games the account owns, then free-to-play games it gets for free |
| `/priority <account> <id> <high\|normal\|low>` | Which games get a slot first |
| `/rotation <on\|off>` | With more than 32 games, the waiting ones take turns (`/antiban` does the same) |
| `/title <account\|all> <text\|off>` | Custom *"playing: ..."* title |
| `/persona <account\|all> <state>` | `online` · `away` · `busy` · `snooze` · `invisible` · `offline` |
| `/kick <account\|all>` | Kick other game sessions on the account |

</details>

<details>
<summary><b>👤 Accounts & Steam Guard</b></summary>

| Command | Description |
|---|---|
| `/addaccount <account> <password> [secret]` | Add an account (your message is deleted right away) |
| `/removeaccount <account> confirm` | Remove an account and its saved session |
| `/setpassword <account> <password>` | Change the saved password (your message is deleted right away) |
| `/code <account> <code>` | Send a Steam Guard code |
| `/secret <account> <shared_secret\|off>` | Enable automatic codes |
| `/restart <account\|all>` | Force a new login |

</details>

<details>
<summary><b>🔧 System</b></summary>

| Command | Description |
|---|---|
| `/alerts` · `/settings` | Which alerts you get, quiet hours, daily report and other options |
| `/backup` | Create, check and restore encrypted backups |
| `/update` | Update the bot from GitHub |
| `/help` | List all commands |

</details>

> 💡 Game IDs are in the Steam store link: `store.steampowered.com/app/`**`730`**`/` → Counter-Strike 2

---

## 🔄 Auto-updates

Every 6 hours (or when you send `/update`) the Pi checks GitHub for a new version and restarts the bot with it.

- 🧪 **Tested first:** every change runs through [CI](../../actions) (syntax, ShellCheck, known vulnerabilities, a real install with systemd and tests of the commands and of failures). The Pi only installs versions that passed.
- 💾 **Backup first:** accounts, settings and sessions are saved before each update.
- ↩️ **Rollback:** if the new version does not load, or keeps crashing after the restart, the Pi goes back to the previous one by itself and skips the bad one.

You get a Telegram message: **🆕 Bot updated to ...**

> Coming from version 1? Just send `/update`. Accounts, sessions and settings stay as they are. Details in the [changelog](CHANGELOG.md#200---2026-12-30).

---

## 💾 Backups

The bot makes one every week and before each update, encrypted, and keeps the last 5 in `data/backups`. They are on the same SD card, so copy one to another machine now and then **together with** `data/backup.key`, or set your own `BACKUP_PASSWORD` in `.env`:

```bash
scp "pi@raspberrypi:SteamBot/data/backups/*.sbk" .
```

How to restore, and what is protected and what is not: **[SECURITY.md](SECURITY.md)**.

---

## 🩺 Something is wrong?

Send `/health` first: it says what is wrong and what to do. If the bot does not answer, run this on the Pi:

```bash
cd ~/SteamBot && node tools/doctor.js
```

| Problem | What to do |
|---|---|
| The bot does not answer at all | Only the IDs in `AUTHORIZED_USERS` can control it. Check `.env`, then `sudo systemctl restart steambot` |
| It asks for a Steam Guard code | Send `/code <account> <code>`. The session is saved, so restarts don't ask again |
| Steam rejects the password | `/setpassword <account> <password>` |
| An account is ⏸️ | Somebody is playing on it. Idling goes on by itself when they stop |
| A game gains no hours | `/hours` marks the games that are not in the library: Steam doesn't count those |
| Some games never run | Only 32 run at the same time. Turn on `/rotation on` or choose with `/priority` |
| "Still being tested" after `/update` | GitHub is checking the new version. Try again in a few minutes |

Still stuck? [Open an issue](../../issues) with the output of `doctor.js`. It has no passwords, tokens or account names.

---

## 🛠️ Useful commands on the Pi

```bash
journalctl -u steambot -f                 # live logs
sudo systemctl restart steambot           # restart the bot
sudo systemctl status steambot            # service status
systemctl list-timers steambot-update     # next automatic update

cd ~/SteamBot
node tools/doctor.js                      # something is wrong? This finds it (no secrets in the output)
node tools/backup.js list                 # backups without Telegram
sudo bash install.sh                      # repair the installation
sudo bash install.sh --uninstall          # remove the services (keeps the accounts unless you say so)
```

---

## 📁 Project structure

| File | Purpose |
|---|---|
| `bot.js` | Starts the bot |
| `src/` | The bot: `steam/`, `telegram/`, statistics, health, backups, updates... |
| `tools/` | `doctor.js` and `backup.js`, to use on the Pi |
| `install.sh` | Installer and uninstaller |
| `update.sh` | Update from GitHub, with rollback |
| `CHANGELOG.md` | What changed in each version |
| `SECURITY.md` | What is protected, how, and what is not |
| `docs/COMMANDS.md` | Every command and option |
| `docs/ARCHITECTURE.md` | How the code is organized |
| `steambot.service` | systemd service (starts with the Pi) |
| `.github/workflows/ci.yml` | Tests every change before the Pi installs it |
| `test/` | Tests with a fake Steam and a fake Telegram (`npm test`) |
| `.env` 🔒 | Telegram token and authorized users |
| `accounts.json` 🔒 | Steam accounts and games |
| `data/` 🔒 | Saved sessions, statistics, settings and backups |

> 🔒 **Private files** contain passwords and tokens. They stay on your Pi and are **never** committed to GitHub (see `.gitignore`).

---

## 📄 License

Released under the [MIT License](LICENSE). Free to use, modify and share.

---

## ⚠️ Disclaimer

This project is not affiliated with Valve or Steam. Idling games may go against the Steam Subscriber Agreement. Use it at your own risk.

<div align="center">

<br>

Made to run nonstop on a 🍓 Raspberry Pi.

</div>
