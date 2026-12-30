# Changelog

All notable changes to SteamBot are listed here.
The project follows [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

## [2.0.0] - 2026-12-30

The bot was rewritten in small modules and got a control panel with buttons. All the commands of version 1 still work, and accounts, sessions and settings are kept.

### Upgrading from version 1
- **Nothing to edit.** Send `/update`, or wait for the automatic update. On a Pi Zero it can take several minutes.
- **Node.js 18 or newer** is needed (`node -v` shows yours). The current Raspberry Pi OS has it.
- Optional: run `cd ~/SteamBot && sudo bash install.sh` once. `/update` cannot change system files, and the installer brings the stricter service of this version. It asks for nothing that is already set.
- `/antiban` no longer makes pauses. It only rotates games, every 4 hours instead of about 2, and only on accounts with more games than slots.
- If the new version keeps crashing on your Pi, it goes back to the previous one by itself.
- To go back by hand, turn off the automatic updates first, or version 2 is installed again:
  ```bash
  sudo systemctl disable --now steambot-update.timer
  cd ~/SteamBot && git fetch --tags && git reset --hard v1.2.1
  npm install --omit=dev --no-audit --no-fund
  sudo systemctl restart steambot
  ```
  Version 1 reads the same accounts and sessions. It ignores priorities and only knows 32 games per account: it drops the others from the list when it saves it.

### Added
- `/dashboard`: control panel with buttons for accounts, games, statistics, health, alerts, settings and backups. The **Start** button of Telegram opens it.
- Up to 200 games per account. `/priority` chooses which get one of the 32 slots, and `/rotation` lets the others take turns.
- `/statistics`: hours gained today, in 7 and in 30 days, per account and per game.
- `/health`: checks Telegram, Steam, the accounts, memory, temperature, power, disk, files and updates, and says what to do.
- `/events` and `/logs`: what happened, without opening an SSH session.
- `/alerts` and `/settings`: choose the alerts, quiet hours and a daily report.
- `/backup`: encrypted backups, every week and before each update. Also `node tools/backup.js` on the Pi.
- `/setpassword` changes the saved password of an account.
- Read-only access for other people, with `VIEWER_USERS` in `.env`.
- `node tools/doctor.js` finds what is wrong with an installation, even when the bot does not start. Its output has no passwords, tokens or account names.
- `sudo bash install.sh --uninstall` removes the services. Accounts are only deleted if you type `DELETE`.

### Changed
- A new version that keeps crashing after the restart is undone and skipped. Before, only problems found before the restart were undone.
- `accounts.json` has a backup copy, used when the file is damaged.
- Installer: checks the answers of the setup wizard, asks only for the missing settings, uses a Node.js that is already installed, and ends by saying if the bot is really running.
- The service has fewer permissions. If npm runs out of memory during an update, only npm stops, not the bot.
- `/addaccount`, `/secret` and `/setpassword` are refused in groups.
- `/removeaccount` also deletes the backups made before, which may contain the account, and makes a new one without it. See [SECURITY.md](SECURITY.md).

### Fixed
- Installer: on machines without Wi-Fi, the power saving service delayed every boot by up to 90 seconds.
- Installer: the swap was set to 512 MB even when it was bigger.
- Installer: the watchdog line could end up in a section of `config.txt` for another Pi model.
- Installer: it did not work on systems without `sudo`.

### Testing
- Tests of every module, of several accounts at the same time, of updates with real git repositories, and of memory use.
- CI also runs on Node.js 18, refuses high and critical vulnerabilities, updates the libraries inside the restricted service, and tests the uninstaller.

## [1.2.1] - 2026-12-27

### Fixed
- Version 1.2.0 could not be installed on the Raspberry Pi: its npm (9.2) refused one of the library replacements, so the update rolled back. That replacement was removed. It was for `request`, an old library that is installed but never loaded by the bot. `npm audit` now reports 7 moderate problems, all from that library, and none high or critical.

### Testing
- CI installs the libraries with the same npm version as the Raspberry Pi.
- Release tags no longer test the same commit again, which made `/update` wait.

## [1.2.0] - 2026-12-27

### Added
- A Telegram message when an account has been offline for more than 30 minutes, and another when it is back. Reconnecting is silent, so an account could stay offline for hours unnoticed.
- A warning on Telegram when `accounts.json` cannot be saved (for example, a full SD card). Before, the bot answered as if the change had been saved.

### Fixed
- Telegram messages are sent again when the network or Telegram fails. Right after a reboot the Wi-Fi is often not up yet, and the messages were lost.
- The session check asks Steam two different questions instead of one, so healthy accounts are not reconnected when Steam stops answering one of them.
- A Steam Guard code sent more than 10 minutes after the request could be thrown away by the watchdog during the login.

### Security
- Updated the libraries used by the Steam and Telegram packages: `npm audit` went from 18 known vulnerabilities (3 critical) to 0.
- People who are not authorized get at most one answer per hour, so they cannot use up the bot's Telegram message limit.

### Testing
- Updates check that the libraries load before restarting the bot, and roll back if they do not.
- New tests for failures: Telegram unreachable, Steam silent, accounts offline. They use the real Telegram library against a local fake server.

## [1.1.0] - 2026-12-19

### Added
- The bot saves the total hours of every game to `data/hours.json` every 30 minutes, so other tools (a home dashboard, for example) can show them. The file has only usernames, game IDs and minutes, never passwords or tokens.
- `/fillgames <account|all>` fills every free game slot (up to 32): first the games the account already owns, most played first, then free-to-play games added to its library with a free licence. It never removes a game.
- Local chat for a home dashboard: the last 40 messages with the owner are kept in `data/chat.json` (passwords and shared secrets masked), and commands can be dropped in `data/inbox` by a script on the Pi. Replies still go to Telegram. `/addaccount` and `/secret` are refused from there.

### Fixed
- `/hours` showed the free games added by `/fillgames` as "not in library" when they were never played. It now shows them as 0 h, like `data/hours.json`.

## [1.0.0] - 2026-12-16

First stable release. Version 0.9.1 ran for two weeks on a Raspberry Pi Zero W without a single problem.

### Added
- `/antiban` toggles anti-ban mode in one word. `/mod antiban` still works.
- `/kickothers` works as another name for `/kick`.
- A Telegram message when the Pi has just booted (after a power cut or reboot), so you know the bot is back.

### Changed
- `/status` shows "idling on/off" instead of "boost on/off".
- `package.json` declares the minimum Node.js version (16).

## [0.9.1] - 2026-12-01

### Fixed
- Installer: `apt` could stop to ask a question (e.g. which services to restart) and hang the install, or swallow the answers meant for the setup wizard. It now never asks.
- Installer: a stuck package download no longer hangs the install; it times out after 30 s and retries.

### Testing
- CI now installs the bot from scratch on a clean Linux machine, answers the setup wizard like a person, and checks the config files, their permissions, the services and a second run of the installer.

## [0.9.0] - 2026-12-01

First public release. Fully working and in daily use; version 1.0.0 will follow once the remaining improvements are done.

### Features
- Idle up to 32 games per account, on multiple Steam accounts at the same time.
- Full control from Telegram: `/status`, `/hours`, `/listgames`, `/start`, `/stop`, `/addgame`, `/removegame`, `/title`, `/persona`, `/kick`, `/mod antiban`.
- Add and remove Steam accounts from Telegram with `/addaccount` and `/removeaccount`.
- Saved Steam sessions: restarts never ask for a Steam Guard code.
- Steam Guard codes over Telegram (`/code`) or fully automatic with a `shared_secret` (`/secret`).
- Optional anti-ban mode with pauses and game rotation.
- Automatic updates from GitHub every 6 hours, or on demand with `/update`.
- Setup wizard in `install.sh`: asks for the Telegram token, Telegram ID and Steam accounts.
- Version shown in `/status` and in the update message.

### Reliability
- Auto-reconnect and detection of dead connections.
- Hardware watchdog and Wi-Fi power saving turned off on the Raspberry Pi.
- SD-card-safe file writes and a backup of every saved session.
- Updates are only installed after passing CI, and roll back automatically if the new version fails on the Pi.

### Testing
- CI on every change: syntax check, ShellCheck, a startup test and a test of every Telegram command against a fake Steam and Telegram.

[2.0.0]: https://github.com/rNx1337k/SteamBot/releases/tag/v2.0.0
[1.2.1]: https://github.com/rNx1337k/SteamBot/releases/tag/v1.2.1
[1.2.0]: https://github.com/rNx1337k/SteamBot/releases/tag/v1.2.0
[1.1.0]: https://github.com/rNx1337k/SteamBot/releases/tag/v1.1.0
[1.0.0]: https://github.com/rNx1337k/SteamBot/releases/tag/v1.0.0
[0.9.1]: https://github.com/rNx1337k/SteamBot/releases/tag/v0.9.1
[0.9.0]: https://github.com/rNx1337k/SteamBot/releases/tag/v0.9.0
