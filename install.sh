#!/bin/bash
# SteamBot installer for Raspberry Pi (tested on a Pi Zero W with Raspberry Pi OS Lite 32-bit).
# Usage:  cd ~/SteamBot && sudo bash install.sh
# Safe to run again at any time: it only changes what is needed.
# Every start/restart uses --no-block: systemd handles them in the background, so the install never hangs.
set -e

if [ "$EUID" -ne 0 ]; then
    echo "Run it with sudo: sudo bash install.sh"
    exit 1
fi

BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
BOT_USER="${SUDO_USER:-pi}"

# apt must never stop to ask questions (e.g. "which services should be restarted?"):
# it would hang the install, and it would read the answers meant for the setup wizard
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
# Slow or flaky connections: give up on a stuck download after 30 s and retry it
APT_OPTS=(-o Acquire::Retries=5 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)

# If the SSH connection drops halfway (e.g. Wi-Fi reconnects), the install keeps going until the end.
# Everything is logged to install.log so you can check it later: tail install.log
trap '' HUP
exec > >(tee --output-error=warn -a "$BOT_DIR/install.log") 2>&1
echo "==> $(date '+%F %T') Folder: $BOT_DIR | User: $BOT_USER"

echo "==> Node.js (the Raspberry Pi OS package works on ARMv6)"
apt-get "${APT_OPTS[@]}" update
apt-get "${APT_OPTS[@]}" install -y nodejs npm git curl
node -v
# The dependencies need Node 16+. The "Legacy" image (Bullseye) ships Node 12:
# the bot would install but fail to start.
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 16 ]; then
    echo "❌ Node.js $(node -v 2>/dev/null) is too old (16 or newer is required)."
    echo "   Flash the current Raspberry Pi OS Lite 32-bit (not the Legacy one) and run this again."
    exit 1
fi

# ---------- Setup wizard (only asks for what is missing) ----------
ask() { # ask <prompt> <var> [silent]
    local reply
    if [ "${3:-}" = silent ]; then read -r -s -p "$1" reply </dev/tty; echo >/dev/tty
    else read -r -p "$1" reply </dev/tty; fi
    printf -v "$2" '%s' "$reply"
}

if [ ! -f "$BOT_DIR/.env" ] || [ ! -f "$BOT_DIR/accounts.json" ]; then
    if [ ! -r /dev/tty ]; then
        echo "❌ .env or accounts.json is missing. Run the installer from a terminal so it can ask for them."
        exit 1
    fi
    echo
    echo "==> Setup"
fi

if [ ! -f "$BOT_DIR/.env" ]; then
    echo "   Telegram bot token: open @BotFather on Telegram → /newbot (or /mybots → API Token)."
    while :; do
        ask "   Bot token: " TG_TOKEN silent
        [[ "$TG_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] && break
        echo "   That doesn't look like a bot token (it looks like 123456789:AAH...). Try again."
    done
    echo "   Your Telegram user ID: send any message to @userinfobot and copy the Id number."
    echo "   (Several people? Separate the IDs with commas.)"
    while :; do
        ask "   Telegram ID(s): " TG_USERS
        TG_USERS="${TG_USERS// /}"
        [[ "$TG_USERS" =~ ^-?[0-9]+(,-?[0-9]+)*$ ]] && break
        echo "   Only numbers, separated by commas. Try again."
    done
    umask 077
    printf 'TELEGRAM_TOKEN=%s\nAUTHORIZED_USERS=%s\n' "$TG_TOKEN" "$TG_USERS" > "$BOT_DIR/.env"
    umask 022
    unset TG_TOKEN
    echo "   ✅ .env created"
fi

if [ ! -f "$BOT_DIR/accounts.json" ]; then
    ACCOUNTS_JSON='{"accounts":[]}'
    echo "   Steam accounts: you can add them now, or later from Telegram with /addaccount."
    while :; do
        ask "   Add a Steam account now? [y/N] " ADD
        [[ "$ADD" =~ ^[yYsS] ]] || break
        ask "     Steam username: " ST_USER
        ask "     Steam password: " ST_PASS silent
        ask "     Game IDs to idle, separated by spaces [730]: " ST_GAMES
        ACCOUNTS_JSON=$(ACC="$ACCOUNTS_JSON" U="$ST_USER" P="$ST_PASS" G="${ST_GAMES:-730}" node -e '
            const c = JSON.parse(process.env.ACC);
            const games = [...new Set(process.env.G.split(/[\s,]+/).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 32);
            c.accounts.push({ username: process.env.U.trim(), password: process.env.P, games });
            console.log(JSON.stringify(c, null, 2));')
        unset ST_PASS
        echo "     ✅ $ST_USER added"
    done
    umask 077
    printf '%s\n' "$ACCOUNTS_JSON" > "$BOT_DIR/accounts.json"
    umask 022
    unset ACCOUNTS_JSON
    echo "   ✅ accounts.json created"
fi

echo "==> 512 MB swap (npm install needs the memory on a Zero W)"
if [ -f /etc/dphys-swapfile ]; then
    sed -i 's/^CONF_SWAPSIZE=.*/CONF_SWAPSIZE=512/' /etc/dphys-swapfile
    systemctl --no-block restart dphys-swapfile || true
fi

echo "==> Dependencies"
sudo -u "$BOT_USER" bash -c "cd '$BOT_DIR' && npm install --omit=dev --no-audit --no-fund"
# npm sometimes rewrites package-lock.json; restore it so it never blocks an update
[ -d "$BOT_DIR/.git" ] && sudo -u "$BOT_USER" git -C "$BOT_DIR" checkout -- package-lock.json 2>/dev/null || true
sudo -u "$BOT_USER" node --check "$BOT_DIR/bot.js"

echo "==> Permissions of the files with passwords"
chmod 600 "$BOT_DIR/accounts.json" "$BOT_DIR/.env"
mkdir -p "$BOT_DIR/data"
chown -R "$BOT_USER":"$BOT_USER" "$BOT_DIR"

echo "==> Turning off Wi-Fi power saving (main cause of dropouts on a Zero W)"
cat > /etc/systemd/system/wifi-powersave-off.service <<EOF
[Unit]
Description=Turn off Wi-Fi power saving
After=sys-subsystem-net-devices-wlan0.device
Wants=sys-subsystem-net-devices-wlan0.device

[Service]
Type=oneshot
ExecStart=/sbin/iw dev wlan0 set power_save off
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
apt-get "${APT_OPTS[@]}" install -y iw
systemctl enable wifi-powersave-off.service || true
systemctl --no-block start wifi-powersave-off.service || true
# On Bookworm and later, NetworkManager turns power saving back on when Wi-Fi reconnects
if [ -d /etc/NetworkManager/conf.d ]; then
    NM_CONF=/etc/NetworkManager/conf.d/wifi-powersave-off.conf
    # Only reload when it changed: a reload can drop Wi-Fi (and the SSH session) for a few seconds
    if ! grep -qs 'wifi.powersave = 2' "$NM_CONF"; then
        printf '[connection]\nwifi.powersave = 2\n' > "$NM_CONF"
        systemctl --no-block reload NetworkManager || true
    fi
fi

echo "==> Hardware watchdog (reboots the Pi if the system freezes)"
CONFIG_TXT=/boot/firmware/config.txt
[ -f "$CONFIG_TXT" ] || CONFIG_TXT=/boot/config.txt
# config.txt only exists on a Raspberry Pi; on other machines this step is skipped
if [ -f "$CONFIG_TXT" ]; then
    grep -q '^dtparam=watchdog=on' "$CONFIG_TXT" || echo 'dtparam=watchdog=on' >> "$CONFIG_TXT"
fi
mkdir -p /etc/systemd/system.conf.d
cat > /etc/systemd/system.conf.d/watchdog.conf <<EOF
[Manager]
RuntimeWatchdogSec=15
RebootWatchdogSec=2min
EOF

echo "==> Limiting logs (saves the SD card)"
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/steambot.conf <<EOF
[Journal]
SystemMaxUse=50M
EOF
systemctl --no-block restart systemd-journald

echo "==> Bot service"
sed -e "s#/home/pi/SteamBot#$BOT_DIR#g" -e "s#^User=.*#User=$BOT_USER#" \
    "$BOT_DIR/steambot.service" > /etc/systemd/system/steambot.service
systemctl daemon-reload
systemctl enable systemd-time-wait-sync.service || true
systemctl enable steambot.service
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

echo
echo "✅ Installed. Logs: journalctl -u steambot -f"
echo "   Open your bot on Telegram, press Start and send /status."
echo "   (Reboot the Pi once to turn on the hardware watchdog: sudo reboot)"
