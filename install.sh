#!/bin/bash
# SteamBot installer for Raspberry Pi OS Lite (32 and 64-bit), Debian and Ubuntu.
# Tested on a Pi Zero W with Raspberry Pi OS Lite 32-bit.
#
#   sudo bash install.sh               install, repair or finish an interrupted install
#   sudo bash install.sh --uninstall   remove the services (accounts and sessions are kept unless you say so)
#
# Safe to run again at any time: it only asks for what is missing and only changes what is needed.
# Every start/restart uses --no-block: systemd handles them in the background, so the install never hangs.
set -e

MIN_NODE=18
START_WAIT=120  # seconds to wait for the bot at the end (a Pi Zero W needs about 30)

case "${1:-}" in
    ''|--uninstall) ;;
    -h|--help) sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)"; exit 1 ;;
esac

if [ "$EUID" -ne 0 ]; then
    echo "Run it with sudo: sudo bash install.sh"
    exit 1
fi

fail() { echo "❌ $1"; shift; for line in "$@"; do echo "   $line"; done; exit 1; }

BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
# /dev/tty always exists; opening it only works when there is a terminal
has_terminal() { { : </dev/tty; } 2>/dev/null; }

command -v apt-get >/dev/null || fail "This installer needs a Debian-based system (Raspberry Pi OS, Debian, Ubuntu)."
[ -d /run/systemd/system ] || fail "This system does not run systemd, which starts the bot and keeps it running."

# ---------- Uninstall ----------
if [ "${1:-}" = --uninstall ]; then
    echo "==> Removing the SteamBot services"
    for unit in steambot-update.timer steambot-update.service steambot.service; do
        timeout 100 systemctl stop "$unit" 2>/dev/null || true
        systemctl disable "$unit" 2>/dev/null || true
        rm -f "/etc/systemd/system/$unit"
    done
    echo "==> Undoing the system settings of the installer"
    systemctl disable wifi-powersave-off.service 2>/dev/null || true
    rm -f /etc/systemd/system/wifi-powersave-off.service /etc/NetworkManager/conf.d/wifi-powersave-off.conf \
        /etc/systemd/system.conf.d/watchdog.conf /etc/systemd/journald.conf.d/steambot.conf
    systemctl daemon-reload
    # Without the unit file the state is still known while the process runs
    if systemctl is-active --quiet steambot.service; then
        fail "The bot is still running, so nothing else was removed." "Reboot and run this again."
    fi
    ANSWER=
    if has_terminal; then
        echo
        echo "   Your accounts, passwords, saved sessions, hours and backups are still in $BOT_DIR."
        echo "   Deleting them cannot be undone: every account will need a new Steam Guard code."
        read -r -p "   Type DELETE to delete them too, or press Enter to keep them: " ANSWER </dev/tty || ANSWER=
    fi
    if [ "$ANSWER" = DELETE ]; then
        rm -rf "${BOT_DIR:?}/data"
        # The copies too (.bak, .damaged, .tmp): they have the same passwords
        rm -f "$BOT_DIR"/.env "$BOT_DIR"/.env.tmp "$BOT_DIR"/install.log "$BOT_DIR"/accounts.json* "$BOT_DIR"/boosting.json*
        echo "✅ Uninstalled, and the accounts and sessions were deleted."
    else
        echo "✅ Uninstalled. Accounts and sessions kept: run the installer again to bring the bot back."
    fi
    echo "   Not touched: the folder $BOT_DIR, the installed packages, the swap size and the watchdog line in config.txt."
    exit 0
fi

# ---------- Who runs the bot, and where ----------
BOT_USER="${SUDO_USER:-}"
if [ -z "$BOT_USER" ] || [ "$BOT_USER" = root ]; then
    # Run from a root shell: use the owner of the folder
    BOT_USER="$(stat -c %U "$BOT_DIR")"
    [ "$BOT_USER" != root ] || BOT_USER=pi
fi
id "$BOT_USER" >/dev/null 2>&1 || fail "There is no normal user to run the bot (it should not run as root)." \
    "Log in with your own user and run: sudo bash install.sh"
BOT_HOME="$(getent passwd "$BOT_USER" | cut -d: -f6)"
[[ "$BOT_DIR" =~ ^/[A-Za-z0-9/._-]+$ ]] || fail "The folder $BOT_DIR has spaces or special characters, which systemd does not accept here." \
    "Move it, for example to $BOT_HOME/SteamBot, and run this again."

# runuser is always there; sudo is not (a minimal Debian has none)
as_user() { runuser -u "$BOT_USER" -- env HOME="$BOT_HOME" USER="$BOT_USER" LOGNAME="$BOT_USER" "$@"; }

# Writes stdin to a system file. Fails when it already has that content, so nothing is restarted for nothing
write_if_changed() {
    local content
    content="$(cat)"
    if [ -f "$1" ] && [ "$(cat "$1")" = "$content" ]; then return 1; fi
    mkdir -p "$(dirname "$1")"
    printf '%s\n' "$content" > "$1"
}

# apt must never stop to ask questions (e.g. "which services should be restarted?"):
# it would hang the install, and it would read the answers meant for the setup wizard
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
# Slow or flaky connections: give up on a stuck download after 30 s and retry it.
# On the first boot the system may be installing its own updates: wait for it instead of failing
APT_OPTS=(-o Acquire::Retries=5 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=300)

# If the SSH connection drops halfway (e.g. Wi-Fi reconnects), the install keeps going until the end.
# Everything is logged to install.log so you can check it later: tail install.log
trap '' HUP
touch "$BOT_DIR/install.log"
chmod 600 "$BOT_DIR/install.log"
exec > >(tee --output-error=warn -a "$BOT_DIR/install.log") 2>&1
echo "==> $(date '+%F %T') Folder: $BOT_DIR | User: $BOT_USER"
echo "    $(. /etc/os-release && echo "$PRETTY_NAME") | $(uname -m)"
FREE_MB=$(df -Pm "$BOT_DIR" | awk 'NR == 2 { print $4 }')
[ "${FREE_MB:-9999}" -ge 500 ] || echo "⚠️ Only $FREE_MB MB free on the disk: the install may fail."

# ---------- Packages ----------
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

echo "==> Node.js (the Raspberry Pi OS package works on ARMv6)"
PACKAGES=()
# A good Node.js that is already there stays: the Debian npm package conflicts with the one from NodeSource
if ! command -v npm >/dev/null || [ "$(node_major)" -lt "$MIN_NODE" ]; then PACKAGES+=(nodejs npm); fi
command -v git >/dev/null || PACKAGES+=(git)
command -v curl >/dev/null || PACKAGES+=(curl)
[ -e /etc/ssl/certs/ca-certificates.crt ] || PACKAGES+=(ca-certificates)
HAS_WIFI=0
if [ -e /sys/class/net/wlan0 ]; then
    HAS_WIFI=1
    command -v iw >/dev/null || PACKAGES+=(iw)
fi
if [ ${#PACKAGES[@]} -gt 0 ]; then
    echo "    Installing: ${PACKAGES[*]}"
    apt-get "${APT_OPTS[@]}" update
    apt-get "${APT_OPTS[@]}" install -y "${PACKAGES[@]}"
    hash -r
fi
# Raspberry Pi OS "Legacy" (Bullseye) and Ubuntu 22.04 ship Node 12: the bot would install but fail to start
if [ "$(node_major)" -lt "$MIN_NODE" ]; then
    fail "Node.js $MIN_NODE or newer is required (found: $(node -v 2>/dev/null || echo none))." \
        "Raspberry Pi: flash the current Raspberry Pi OS Lite (not the Legacy one) and run this again." \
        "Others: use Debian 12, Ubuntu 24.04 or newer."
fi
NODE_BIN="$(command -v node)"
as_user test -x "$NODE_BIN" || fail "The user $BOT_USER cannot run $NODE_BIN."
echo "    Node.js $(node -v), npm $(npm -v)"

# ---------- Setup wizard (only asks for what is missing) ----------
ask() { # ask <prompt> <var> [silent]
    local reply
    if [ "${3:-}" = silent ]; then IFS= read -r -s -p "$1" reply </dev/tty; echo >/dev/tty
    else read -r -p "$1" reply </dev/tty; fi
    printf -v "$2" '%s' "$reply"
}

# Value of a setting in .env, empty when it is missing
env_value() {
    [ -f "$BOT_DIR/.env" ] || return 0
    sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$BOT_DIR/.env" | tail -n 1 | tr -d "\"' \r"
}

# Sets one setting and keeps the other lines. Written aside and renamed: a power cut never leaves half a file
set_env() {
    (
        umask 077
        {
            if [ -f "$BOT_DIR/.env" ]; then
                grep -vE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$BOT_DIR/.env" || true
            fi
            printf '%s=%s\n' "$1" "$2"
        } > "$BOT_DIR/.env.tmp"
    )
    chown "$BOT_USER": "$BOT_DIR/.env.tmp"
    mv -f "$BOT_DIR/.env.tmp" "$BOT_DIR/.env"
}

NEED_TOKEN=0; NEED_USERS=0; NEED_ACCOUNTS=0
[ -n "$(env_value TELEGRAM_TOKEN)" ] || NEED_TOKEN=1
[ -n "$(env_value AUTHORIZED_USERS)" ] || NEED_USERS=1
# With only the .bak left, the bot repairs accounts.json from it when it starts
[ -f "$BOT_DIR/accounts.json" ] || [ -f "$BOT_DIR/accounts.json.bak" ] || NEED_ACCOUNTS=1

if [ $((NEED_TOKEN + NEED_USERS + NEED_ACCOUNTS)) -gt 0 ]; then
    has_terminal || fail ".env or accounts.json is missing or incomplete. Run the installer from a terminal so it can ask for them."
    echo
    echo "==> Setup"
fi

if [ "$NEED_TOKEN" = 1 ]; then
    echo "   Telegram bot token: open @BotFather on Telegram → /newbot (or /mybots → API Token)."
    while :; do
        ask "   Bot token: " TG_TOKEN silent
        TG_TOKEN="${TG_TOKEN//[[:space:]]/}"
        [[ "$TG_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] && break
        echo "   That doesn't look like a bot token (it looks like 123456789:AAH...). Try again."
    done
    set_env TELEGRAM_TOKEN "$TG_TOKEN"
    unset TG_TOKEN
fi

if [ "$NEED_USERS" = 1 ]; then
    echo "   Your Telegram user ID: send any message to @userinfobot and copy the Id number."
    echo "   (Several people? Separate the IDs with commas.)"
    while :; do
        ask "   Telegram ID(s): " TG_USERS
        TG_USERS="${TG_USERS//[[:space:]]/}"
        [[ "$TG_USERS" =~ ^-?[0-9]+(,-?[0-9]+)*$ ]] && break
        echo "   Only numbers, separated by commas. Try again."
    done
    set_env AUTHORIZED_USERS "$TG_USERS"
fi
[ $((NEED_TOKEN + NEED_USERS)) -eq 0 ] || echo "   ✅ .env created"

if [ "$NEED_ACCOUNTS" = 1 ]; then
    ACCOUNTS_JSON='{"accounts":[]}'
    NAMES=' '
    echo "   Steam accounts: you can add them now, or later from Telegram with /addaccount."
    while :; do
        ask "   Add a Steam account now? [y/N] " ADD
        [[ "$ADD" =~ ^[yYsS] ]] || break
        while :; do
            ask "     Steam username: " ST_USER
            if [[ ! "$ST_USER" =~ ^[A-Za-z0-9_.@-]{2,64}$ ]]; then
                echo "     That is not a Steam username (the name you log in with, not the one on your profile). Try again."
            elif [[ "${ST_USER,,}" =~ ^(all|todas|todos)$ ]]; then
                echo "     That name is reserved for commands (/start all, ...). Try again."
            elif [[ "$NAMES" == *" ${ST_USER,,} "* ]]; then
                echo "     $ST_USER was already added. Try again."
            else break; fi
        done
        while :; do
            ask "     Steam password: " ST_PASS silent
            [ -n "$ST_PASS" ] && break
            echo "     The password can't be empty. Try again."
        done
        while :; do
            ask "     Game IDs to idle, separated by spaces [730]: " ST_GAMES
            ST_GAMES="${ST_GAMES//,/ }"
            [ -n "${ST_GAMES// /}" ] || ST_GAMES=730
            if [[ ! "$ST_GAMES" =~ ^[[:space:]]*([1-9][0-9]{0,9}[[:space:]]*)+$ ]]; then
                echo "     Only numbers (they are in the Steam store link: store.steampowered.com/app/730). Try again."
            elif [ "$(wc -w <<<"$ST_GAMES")" -gt 32 ]; then
                echo "     32 games at most here. Try again."
            else break; fi
        done
        ACCOUNTS_JSON=$(ACC="$ACCOUNTS_JSON" U="$ST_USER" P="$ST_PASS" G="$ST_GAMES" node -e '
            const c = JSON.parse(process.env.ACC);
            const games = [...new Set(process.env.G.trim().split(/\s+/).map(Number))];
            c.accounts.push({ username: process.env.U, password: process.env.P, games });
            console.log(JSON.stringify(c, null, 2));')
        unset ST_PASS
        NAMES="$NAMES${ST_USER,,} "
        echo "     ✅ $ST_USER added"
    done
    ( umask 077; printf '%s\n' "$ACCOUNTS_JSON" > "$BOT_DIR/accounts.json.tmp" )
    chown "$BOT_USER": "$BOT_DIR/accounts.json.tmp"
    mv -f "$BOT_DIR/accounts.json.tmp" "$BOT_DIR/accounts.json"
    unset ACCOUNTS_JSON
    echo "   ✅ accounts.json created"
fi

# ---------- Files and libraries ----------
echo "==> Permissions of the files with passwords"
mkdir -p "$BOT_DIR/data"
# Before npm and git: a folder cloned with sudo belongs to root and they could not write to it
chown -R "$BOT_USER": "$BOT_DIR"
for f in "$BOT_DIR"/.env "$BOT_DIR"/accounts.json*; do
    [ ! -f "$f" ] || chmod 600 "$f"
done

# Newer Raspberry Pi OS versions manage the swap themselves and don't have this file
if [ -f /etc/dphys-swapfile ]; then
    SWAP_MB=$(sed -nE 's/^CONF_SWAPSIZE=([0-9]+).*/\1/p' /etc/dphys-swapfile | tail -n 1)
    if [ "${SWAP_MB:-0}" -lt 512 ]; then
        echo "==> 512 MB swap (npm install needs the memory on a Zero W)"
        sed -i '/^CONF_SWAPSIZE=/d' /etc/dphys-swapfile
        echo 'CONF_SWAPSIZE=512' >> /etc/dphys-swapfile
        systemctl --no-block restart dphys-swapfile || true
    fi
fi

echo "==> Dependencies (can take several minutes on a Pi Zero)"
# An update was cut while npm was working: npm would trust the half-copied libraries, so start again
if [ -e "$BOT_DIR/data/installing" ]; then rm -rf "$BOT_DIR/node_modules" "$BOT_DIR/data/node_modules.old"; fi
# The lock of update.sh: never two npm at the same time in this folder
as_user flock -w 1800 "$BOT_DIR/data/update.lock" \
    bash -c 'cd "$1" && npm install --omit=dev --no-audit --no-fund' _ "$BOT_DIR" ||
    fail "The libraries could not be installed. Check the internet connection and run this again."
# npm sometimes rewrites package-lock.json; restore it so it never blocks an update
[ -d "$BOT_DIR/.git" ] && as_user git -C "$BOT_DIR" checkout -- package-lock.json 2>/dev/null || true
# Loads the code and every library without starting the bot: better to find a broken install here than after the restart
as_user node --check "$BOT_DIR/bot.js"
as_user bash -c 'cd "$1" && node -e "
    for (const name of Object.keys(require(\"./package.json\").dependencies)) require(name);
    const load = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(f => f.isDirectory()
        ? load(dir + \"/\" + f.name) : f.name.endsWith(\".js\") && require(dir + \"/\" + f.name));
    load(\"./src\");"' _ "$BOT_DIR" || fail "The bot or its libraries do not load." \
    "Delete the folder $BOT_DIR/node_modules and run this again."
rm -f "$BOT_DIR/data/installing"

# ---------- System settings ----------
if [ "$HAS_WIFI" = 1 ]; then
    echo "==> Turning off Wi-Fi power saving (main cause of dropouts on a Zero W)"
    # Only with Wi-Fi: waiting for a wlan0 that never comes would delay every boot by 90 s
    write_if_changed /etc/systemd/system/wifi-powersave-off.service <<EOF || true
[Unit]
Description=Turn off Wi-Fi power saving
After=sys-subsystem-net-devices-wlan0.device
Wants=sys-subsystem-net-devices-wlan0.device

[Service]
Type=oneshot
ExecStart=$(command -v iw || echo /sbin/iw) dev wlan0 set power_save off
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
    systemctl enable wifi-powersave-off.service || true
    systemctl --no-block start wifi-powersave-off.service || true
    # On Bookworm and later, NetworkManager turns power saving back on when Wi-Fi reconnects
    if [ -d /etc/NetworkManager/conf.d ]; then
        # Only reload when it changed: a reload can drop Wi-Fi (and the SSH session) for a few seconds
        if printf '[connection]\nwifi.powersave = 2\n' | write_if_changed /etc/NetworkManager/conf.d/wifi-powersave-off.conf; then
            systemctl --no-block reload NetworkManager || true
        fi
    fi
fi

NEW_WATCHDOG=0
CONFIG_TXT=/boot/firmware/config.txt
[ -f "$CONFIG_TXT" ] || CONFIG_TXT=/boot/config.txt
# config.txt only exists on a Raspberry Pi; on other machines this step is skipped
if [ -f "$CONFIG_TXT" ]; then
    echo "==> Hardware watchdog (reboots the Pi if the system freezes)"
    if ! grep -q '^dtparam=watchdog=on' "$CONFIG_TXT"; then
        # [all]: the file can end in a section that only counts for another Pi model
        printf '\n[all]\ndtparam=watchdog=on\n' >> "$CONFIG_TXT"
        NEW_WATCHDOG=1
    fi
    write_if_changed /etc/systemd/system.conf.d/watchdog.conf <<EOF && NEW_WATCHDOG=1
[Manager]
RuntimeWatchdogSec=15
RebootWatchdogSec=2min
EOF
fi

echo "==> Limiting logs (saves the SD card)"
if printf '[Journal]\nSystemMaxUse=50M\n' | write_if_changed /etc/systemd/journald.conf.d/steambot.conf; then
    systemctl --no-block restart systemd-journald
fi

# ---------- Services ----------
prop() { systemctl show -p "$1" --value steambot.service 2>/dev/null || true; }

echo "==> Bot service"
sed -e "s#/home/pi/SteamBot#$BOT_DIR#g" -e "s#^User=.*#User=$BOT_USER#" -e "s#^ExecStart=/usr/bin/node #ExecStart=$NODE_BIN #" \
    "$BOT_DIR/steambot.service" > /etc/systemd/system/steambot.service
systemctl daemon-reload
# Without timesyncd nothing would ever report the clock as synced, and the bot would wait for it forever
if systemctl is-enabled --quiet systemd-timesyncd.service 2>/dev/null; then
    systemctl enable systemd-time-wait-sync.service || true
fi
systemctl enable steambot.service
OLD_RUN="$(prop InvocationID)"
# --no-block: don't wait for the clock to sync (time-sync), which could hang the install
systemctl --no-block restart steambot.service

echo "==> Automatic updates from GitHub (every 6 hours)"
chmod +x "$BOT_DIR/update.sh"
if [ -d "$BOT_DIR/.git" ]; then
    cat > /etc/systemd/system/steambot-update.service <<EOF
[Unit]
Description=Update SteamBot from GitHub
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash -c 'runuser -u $BOT_USER -- "$BOT_DIR/update.sh"; rc=\$\$?; if [ \$\$rc -eq 0 ]; then systemctl --no-block restart steambot.service; elif [ \$\$rc -ne 10 ]; then exit \$\$rc; fi'
EOF
    cat > /etc/systemd/system/steambot-update.timer <<EOF
[Unit]
Description=Check for SteamBot updates every 6 hours

[Timer]
OnBootSec=20min
OnUnitActiveSec=6h
RandomizedDelaySec=30min

[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable steambot-update.timer
    systemctl --no-block start steambot-update.timer
else
    echo "   (not a git folder: automatic updates are off)"
fi

# ---------- Is it really running? ----------
# The log of the current run only: older runs also have a "Bot started" line
run_log() { journalctl --no-pager -o cat -n 200 "_SYSTEMD_INVOCATION_ID=$(prop InvocationID)" 2>/dev/null || true; }

echo "==> Waiting for the bot to start (at most $START_WAIT s)"
RESULT=waiting
for ((waited = 0; waited < START_WAIT; waited += 3)); do
    sleep 3
    RUN="$(prop InvocationID)"
    if [ -z "$RUN" ] || [ "$RUN" = "$OLD_RUN" ]; then continue; fi  # not restarted yet
    if [ "$(prop ActiveState)" = active ]; then
        RESULT=starting
        if grep -q 'Bot started' <<<"$(run_log)"; then RESULT=running; break; fi
    elif [ "$(prop ExecMainStatus)" = 78 ]; then
        RESULT=config; break  # wrong configuration: systemd does not try again
    else
        RESULT=failing        # stopped; systemd starts it again after 30 s
    fi
done

echo
case "$RESULT" in
    running)
        echo "✅ Installed, and the bot is running. Logs: journalctl -u steambot -f"
        echo "   Open your bot on Telegram, press Start and send /status."
        ;;
    waiting|starting)
        echo "⚠️ Installed, but the bot has not finished starting (it waits for the internet and for the right time)."
        echo "   Check it in a minute: systemctl status steambot"
        ;;
    *)
        echo "❌ Installed, but the bot does not start. Its last messages:"
        run_log | tail -n 8 | sed 's/^/   | /'
        [ "$RESULT" != config ] || echo "   Something in .env or accounts.json is wrong. Fix it and run this again."
        ;;
esac
echo "   If something is wrong: node $BOT_DIR/tools/doctor.js"
[ "$NEW_WATCHDOG" = 0 ] || echo "   (Reboot the Pi once to turn on the hardware watchdog: sudo reboot)"
case "$RESULT" in config|failing) exit 1 ;; esac
