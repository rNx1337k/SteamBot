# Commands

Everything can be done in two ways: with **buttons**, starting at `/dashboard` (or the **Start** button of Telegram), or by **typing** the commands below.

- `<this>` is required, `[this]` is optional.
- Where a command takes `<account|all>`, `all` means every account.
- 👁️ marks what people with read-only access can also use (see [Who can do what](#who-can-do-what)).
- `/help` shows this list in the chat.

## Look

| Command | What it does |
|---|---|
| `/dashboard` 👁️ | Control panel with buttons. `/start` without anything after it does the same |
| `/status` 👁️ | State of every account, RAM, uptime and what needs attention |
| `/accounts` 👁️ | List of accounts, with buttons |
| `/account <account>` 👁️ | One account: connection, games running, rotation, hours, session, last error |
| `/games [account]` 👁️ | Games of an account: which are running, which wait, priorities |
| `/listgames` 👁️ | Games of every account in one message |
| `/hours [account\|all]` 👁️ | Total hours of each game, asked to Steam right now |
| `/statistics [account]` 👁️ | Hours gained today, in 7 and in 30 days, with a chart of 14 days |
| `/health` 👁️ | Check of Telegram, Steam, the accounts, memory, temperature, power, disk, files and updates |
| `/events [account\|errors]` 👁️ | What happened: logins, disconnections, changes, updates, backups |
| `/alerts` 👁️ | Problems right now, and which alerts are on |
| `/logs [account\|errors]` | The latest log lines, with secrets hidden |

## Idling

| Command | What it does |
|---|---|
| `/start <account\|all>` | Start idling |
| `/stop <account\|all>` | Stop idling (the account stays logged in) |
| `/restart <account\|all>` | Log in again |
| `/persona <account\|all> <state>` | Profile status: `online`, `away`, `busy`, `snooze`, `invisible` or `offline` |
| `/title <account\|all> <text\|off>` | Custom *"playing: ..."* title. It takes one of the 32 slots |
| `/kick <account\|all>` | Turn on or off taking the session back when somebody plays on another device. Also `/kickothers` |

## Games

| Command | What it does |
|---|---|
| `/addgame <account> <id...>` | Add games. IDs or store links: `/addgame account1 730 440` |
| `/removegame <account> <id...>` | Remove games. The hours on Steam are kept |
| `/fillgames <account\|all>` | Fill the free slots (up to 32) with games the account owns, then with free-to-play games |
| `/priority <account> <id> <high\|normal\|low>` | Which games get a slot first |
| `/rotation <on\|off>` | Rotation for every account that has no setting of its own |
| `/rotation <account\|all> <hours\|off\|global>` | Rotation of an account: every 1 to 168 hours, off, or back to the general setting |
| `/antiban` | Turns the same general rotation on or off. The old name, kept from version 1 (also `/mod antiban`) |

### More than 32 games

Steam counts hours on 32 games at the same time. An account can have up to 200 in its list:

- **Without rotation**, the games with the highest priority run, and then the first ones of the list. The others wait.
- **With rotation**, the waiting games take turns. Games with `high` priority never leave their slot.
- When every game fits, rotation does nothing.

Rotation exists only to share the slots. It does not hide anything from Steam.

## Accounts and Steam Guard

| Command | What it does |
|---|---|
| `/addaccount <account> <password> [secret]` 🔒 | Add an account |
| `/removeaccount <account> confirm` | Remove an account with its session and statistics. Every backup made before is deleted too, because it may contain the account, and a new one is made without it |
| `/setpassword <account> <password>` 🔒 | Change the saved password after you changed it on Steam |
| `/secret <account> <shared_secret\|off>` 🔒 | Automatic Steam Guard codes |
| `/code <account> <code>` | Answer a Steam Guard request |

🔒 These carry a password or a secret. The bot deletes your message right away, and only accepts them in a private chat with it, never in groups or from the home dashboard.

## Bot

| Command | What it does |
|---|---|
| `/settings` 👁️ | Options, with buttons |
| `/settings <option> <value>` | Change one by typing, for example `/settings quietHours 23-8` |
| `/backup` | List of backups, with buttons |
| `/backup create` | Make a backup now |
| `/backup verify <number>` | Open a backup and check it |
| `/backup restore <number>` | Go back to a backup (asks first, then restarts the bot) |
| `/backup delete` | Delete all backups (asks first) |
| `/update` | Update from GitHub now |
| `/cancel` | Leave a question of the bot without answering |
| `/help` 👁️ | List of commands |

### Options

| Option | Values | Default |
|---|---|---|
| `alerts.errors` | login and connection errors: `on`, `off` | `on` |
| `alerts.offline` | an account is offline for a while, or back | `on` |
| `alerts.idling` | an account started idling | `on` |
| `alerts.session` | a session was saved | `on` |
| `alerts.updates` | the bot was updated, or went back a version | `on` |
| `alerts.system` | restarts, disk, temperature and similar | `on` |
| `alerts.daily` | daily report | `off` |
| `dailyHour` | hour of the daily report, `0` to `23` | `21` |
| `offlineMinutes` | minutes offline before an alert: `15`, `30`, `60`, `120` | `30` |
| `quietHours` | hours without alerts, like `23-8`, or `off`. The alerts arrive together at the end | `off` |
| `rotationHours` | hours between rotations: `1`, `2`, `4`, `8`, `12`, `24` | `4` |
| `autoBackup` | weekly backup | `on` |

Steam Guard requests always arrive, also in the quiet hours: the account stays offline until somebody answers.

## Who can do what

The IDs in `.env` decide it (restart the bot after changing them):

```env
AUTHORIZED_USERS=111111111,222222222
VIEWER_USERS=333333333
```

- `AUTHORIZED_USERS` control everything and get the alerts.
- `VIEWER_USERS` (optional) can only look: the commands with 👁️.
- Everybody else is refused.

## On the Pi

```bash
node tools/doctor.js              # finds what is wrong with the installation; the output has no secrets
node tools/backup.js              # create, list, verify and restore backups without Telegram
sudo bash install.sh              # repairs the installation, asks only for what is missing
sudo bash install.sh --uninstall  # removes the services, keeps the accounts unless you say so
```
