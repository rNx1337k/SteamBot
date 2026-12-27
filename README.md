<div align="center">

<img src="docs/banner.svg" alt="SteamBot" width="100%">

<br>

![Node.js](https://img.shields.io/badge/Node.js-16%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-Zero%20W-C51A4A?style=for-the-badge&logo=raspberrypi&logoColor=white)
![Steam](https://img.shields.io/badge/Steam-Hour%20Booster-000000?style=for-the-badge&logo=steam&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)
![CI](https://img.shields.io/github/actions/workflow/status/rNx1337k/SteamBot/ci.yml?branch=main&style=for-the-badge&label=CI)
[![Release](https://img.shields.io/github/v/release/rNx1337k/SteamBot?style=for-the-badge&color=66c0f4)](https://github.com/rNx1337k/SteamBot/releases/latest)

**Set it up once and forget about it.**<br>
SteamBot logs into your accounts, idles your games, recovers from network drops and updates itself.<br>
You only open Telegram when you want to check on it.

</div>

---

## 📸 Preview

<table>
<tr>
<td width="45%" align="center">
<img src="docs/telegram.svg" alt="Telegram chat with SteamBot" width="340">
</td>
<td width="55%" valign="top">

### Everything from your phone

- 📊 `/status` shows each account, uptime and RAM
- 🎮 Add or remove games and accounts remotely
- ⏱️ `/hours` shows the hours on every game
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
- Up to **32 games per account**
- **Multiple accounts** at the same time
- Custom *"playing: ..."* title
- Profile status: online, away, invisible...
- Optional **anti-ban** mode (pauses and game rotation)

</td>
<td width="50%" valign="top">

### 📱 Telegram control
- Full control from your phone
- Add and remove **accounts and games** remotely
- See **total hours** for every game
- Alerts for errors and Steam Guard requests
- Only answers **authorized users**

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
- **Hardware watchdog** reboots the Pi if it freezes
- SD-card-safe file writes (no corruption on power loss)
- **Auto-updates** from GitHub, with rollback on failure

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

> Tested on a **Raspberry Pi Zero W** running Raspberry Pi OS Lite (32-bit). Also works on other Debian-based Linux machines (Debian, Ubuntu) with systemd.

**1. Clone the project**
```bash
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

**3. Done!** Open your bot on Telegram, press **Start** and send `/status`. 🎉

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

</details>

---

## 💬 Telegram commands

<details open>
<summary><b>📊 Status</b></summary>

| Command | Description |
|---|---|
| `/status` | State of each account, RAM and uptime |
| `/hours [account\|all]` | Total hours on each game |
| `/listgames` | Games on each account |

</details>

<details open>
<summary><b>🎮 Idling</b></summary>

| Command | Description |
|---|---|
| `/start <account\|all>` | Start idling |
| `/stop <account\|all>` | Stop idling |
| `/addgame <account> <id...>` | Add games (e.g. `/addgame account1 730 440`) |
| `/removegame <account> <id...>` | Remove games |
| `/fillgames <account\|all>` | Fill every free slot (up to 32) with games the account owns, then free-to-play games it gets for free |
| `/title <account\|all> <text\|off>` | Custom *"playing: ..."* title |
| `/persona <account\|all> <state>` | `online` · `away` · `busy` · `snooze` · `invisible` · `offline` |
| `/kick <account\|all>` | Kick other game sessions on the account |
| `/antiban` | Toggle pauses and rotation every ~2h |

</details>

<details open>
<summary><b>👤 Accounts & Steam Guard</b></summary>

| Command | Description |
|---|---|
| `/addaccount <account> <password> [secret]` | Add an account (your message is deleted right away) |
| `/removeaccount <account> confirm` | Remove an account and its saved session |
| `/code <account> <code>` | Send a Steam Guard code |
| `/secret <account> <shared_secret\|off>` | Enable automatic codes |
| `/restart <account\|all>` | Force a new login |

</details>

<details open>
<summary><b>🔧 System</b></summary>

| Command | Description |
|---|---|
| `/update` | Update the bot from GitHub |
| `/help` | List all commands |

</details>

> 💡 Game IDs are in the Steam store link: `store.steampowered.com/app/`**`730`**`/` → Counter-Strike 2

---

## 🔄 Auto-updates

Every 6 hours (or when you send `/update`) the Pi checks GitHub for a new version and restarts the bot with it.

- 🧪 **Tested first:** every change runs through [CI](../../actions) (syntax, ShellCheck, a startup test and a test of every Telegram command). The Pi only installs versions that passed.
- ↩️ **Rollback:** if the new code still fails on the Pi, it goes back to the previous version automatically.

You get a Telegram message: **🆕 Bot updated to: ...**

---

## 🛠️ Useful commands on the Pi

```bash
journalctl -u steambot -f                 # live logs
sudo systemctl restart steambot           # restart the bot
sudo systemctl status steambot            # service status
systemctl list-timers steambot-update     # next automatic update
```

---

## 📁 Project structure

| File | Purpose |
|---|---|
| `bot.js` | The bot (Steam + Telegram) |
| `install.sh` | Raspberry Pi installer |
| `update.sh` | Update from GitHub, with rollback |
| `CHANGELOG.md` | What changed in each version |
| `steambot.service` | systemd service (starts with the Pi) |
| `.github/workflows/ci.yml` | Tests every change before the Pi installs it |
| `test/commands.test.js` | Tests every Telegram command against a fake Steam and Telegram |
| `test/reliability.test.js` | Tests what happens when Telegram or Steam fail |
| `.env` 🔒 | Telegram token and authorized users |
| `accounts.json` 🔒 | Steam accounts and games |
| `data/` 🔒 | Saved sessions |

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
