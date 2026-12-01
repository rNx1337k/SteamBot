<div align="center">

<img src="docs/banner.svg" alt="SteamBot" width="100%">

<br>

![Node.js](https://img.shields.io/badge/Node.js-16%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-Zero%20W-C51A4A?style=for-the-badge&logo=raspberrypi&logoColor=white)
![Steam](https://img.shields.io/badge/Steam-Hour%20Booster-000000?style=for-the-badge&logo=steam&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)
![CI](https://img.shields.io/github/actions/workflow/status/rNx1337k/SteamBot/ci.yml?branch=main&style=for-the-badge&label=CI)

**Set it up once and forget about it.**<br>
SteamBot logs into your accounts, idles your games, recovers from network drops and updates itself.<br>
You only open Telegram when you want to check on it.

</div>

---

## 📸 Preview

<div align="center">
<img src="docs/telegram.svg" alt="Telegram chat with SteamBot" width="340">
</div>

Everything from your phone:

- 📊 `/status` shows each account, uptime and RAM
- 🎮 Add or remove games and accounts remotely
- ⏱️ `/hours` shows the hours on every game
- 🔐 Steam Guard codes requested only when needed
- 🆕 Notifies you when it updates itself

---

## ✨ Features

**🚀 Idling**
- Up to **32 games per account**, on **multiple accounts** at the same time
- Custom *"playing: ..."* title and profile status (online, away, invisible...)
- Optional **anti-ban** mode (pauses and game rotation)

**📱 Telegram control**
- Add and remove **accounts and games** from your phone
- See the **total hours** on every game
- Alerts for errors and Steam Guard requests
- Only answers **authorized users**

**🔐 Steam Guard**
- **Saved sessions**: restarts never ask for a code
- **Automatic codes** with a `shared_secret`
- Stops after repeated wrong codes, so the account never gets locked

**🛡️ Reliability**
- **Auto-reconnect** and dead-connection detection
- **Hardware watchdog** reboots the Pi if it freezes
- SD-card-safe file writes (no corruption on power loss)
- **Auto-updates** from GitHub, tested first and rolled back on failure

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
| `/title <account\|all> <text\|off>` | Custom *"playing: ..."* title |
| `/persona <account\|all> <state>` | `online` · `away` · `busy` · `snooze` · `invisible` · `offline` |
| `/kick <account\|all>` | Kick other game sessions on the account |
| `/mod antiban` | Toggle pauses and rotation every ~2h |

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

- `bot.js`: the bot (Steam + Telegram)
- `install.sh`: installer with setup wizard
- `update.sh`: updates from GitHub, with rollback
- `steambot.service`: systemd service, starts the bot with the Pi
- `test/`: tests for every Telegram command, using a fake Steam and Telegram
- `.github/workflows/ci.yml`: runs the tests on every change

## 🔐 Your data stays on your machine

When you install SteamBot, the setup wizard creates three files **on your own Pi**:

- `.env`: your Telegram bot token
- `accounts.json`: your Steam accounts and games
- `data/`: your saved Steam sessions

They are **not part of this repository**. They are listed in `.gitignore`, so they are never uploaded to GitHub, and updates never touch them.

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
