# Architecture

SteamBot is one Node.js process with no database and no web server. `bot.js` is a small launcher; everything else lives in `src/`.

```
bot.js ── src/bootguard.js        goes back to the previous version if a new one cannot start
   └───── src/app.js              creates the services, starts and stops them, sends alerts
             ├─ config, store, util, log, redact, events, settings
             ├─ steam/            manager, account, tokens, library, games
             ├─ telegram/         client, router, commands, menus, format
             ├─ stats, health     hours played, state of the Pi and of the bot
             ├─ backup, updater
             └─ chat              data/chat.json and data/inbox for a home dashboard
```

## The context

`createApp()` builds one object, `ctx`, and gives it to every service:

| Field | What it is |
|---|---|
| `config` | `.env`, file paths and version |
| `timers`, `limits` | every interval and limit; tests pass shorter timers |
| `deps` | `SteamUser`, `SteamTotp`, `TelegramBot`; tests pass fakes |
| `redact`, `log`, `events`, `settings` | base services, created first |
| `library`, `stats`, `accounts`, `backup`, `updater`, `health`, `telegram`, `chat` | the features |
| `notify(type, text, opts)` | alert to every admin |
| `restart(reason, opts)`, `exit(code)` | leave the process |
| `shuttingDown`, `discardState` | checked before reconnecting or writing |
| `failedServices` | services that could not start, with the reason |

Two rules keep the services independent:

- A service never keeps another service in a variable when it is created. It uses `ctx.other` at the moment it needs it, so the creation order does not matter.
- `steam/` knows nothing about Telegram commands and `telegram/` never touches a Steam client. The only link is the API of `ctx.accounts`, `ctx.library` and `ctx.stats`.

## Start

1. `bot.js` runs the boot guard, then `createApp({ rootDir })`. A missing token stops here with exit code 78, which systemd does not restart.
2. `accounts.load()` reads `accounts.json`, or its `.bak` copy. If neither can be used, exit code 78 too.
3. Telegram, Steam accounts, home dashboard, statistics, backups, health and updates start in this order. None is awaited, so a service waiting for the network does not hold the others. If one fails, the reason goes to the log, the events and Telegram, and the rest keep running.

## Stop

`app.shutdown(reason)` marks `ctx.shuttingDown`, writes what is only in memory, logs the accounts off and exits with 0. It never takes longer than `timers.shutdownGrace`. systemd then starts the bot again, which is how `ctx.restart()` works after an update.

After restoring a backup the bot uses `ctx.restart(reason, { discardState: true })`: the restored files must not be overwritten with the old state still in memory. Any code that writes accounts, idling state, settings or sessions checks `ctx.discardState` first.

An uncaught exception goes through the same shutdown, with exit code 1. An unhandled rejection is only logged.

## Alerts

Every alert has a type: `errors`, `offline`, `idling`, `session`, `updates`, `system`, `daily` or `guard`. Each type can be turned off in the settings, except `guard`: an account waiting for a Steam Guard code stays offline until somebody answers.

During the quiet hours alerts are kept and arrive together at the end, also when the bot restarted in between. Steam Guard requests are never held. The daily report goes out at the hour chosen by the owner, even inside the quiet hours.

## Files

| File | Contents |
|---|---|
| `.env` | Telegram token, admins and viewers |
| `accounts.json` | accounts, passwords, games and options |
| `boosting.json` | which accounts are idling, rotation on or off |
| `data/tokens/` | saved Steam sessions |
| `data/settings.json` | options changed from Telegram |
| `data/events.json`, `data/stats.json` | history |
| `data/hours.json`, `data/chat.json`, `data/inbox/` | read and written by a home dashboard |
| `data/version`, `data/updates.json` | installed version and update history |
| `data/backups/` | encrypted backups |

Files that matter are written to a temporary file, synced and renamed (`src/store.js`), so a power cut leaves the old or the new content, never half of it. History is written rarely, to spare the SD card.

`hours.json`, `chat.json`, `inbox/` and the existing fields of `accounts.json` and `boosting.json` are a public interface: new fields may be added, nothing else may change.

## Adding things

- **A command**: add it in `src/telegram/commands.js`. Put the work in the service it belongs to, not in the command.
- **An option**: add it to `DEFINITIONS` in `src/settings.js`. It is validated, saved and listed from there.
- **A service**: export `createX(ctx)`, create it in `src/app.js` and give it `start()` and `stop()` if it has timers. Its timers use `unref()`: the one that keeps the process alive is in `src/app.js`.

Errors meant for the user are made with `userError(message)` from `src/util.js`. Any other error is a fault and goes to the log.
