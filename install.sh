#!/bin/bash
# Instalação do SteamBot num Raspberry Pi Zero W (Raspberry Pi OS Lite 32-bit)
# Todos os start/restart usam --no-block: o systemd trata deles em segundo plano e a instalação nunca fica pendurada
# Uso:  cd ~/SteamBot && sudo bash install.sh
set -e

if [ "$EUID" -ne 0 ]; then
    echo "Corre com sudo: sudo bash install.sh"
    exit 1
fi

BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
BOT_USER="${SUDO_USER:-pi}"

# Se a ligação SSH cair a meio (ex.: o Wi-Fi religa), a instalação continua até ao fim.
# Tudo fica registado em install.log para ver depois: tail install.log
trap '' HUP
exec > >(tee --output-error=warn -a "$BOT_DIR/install.log") 2>&1
echo "==> $(date '+%F %T') Pasta: $BOT_DIR | Utilizador: $BOT_USER"

echo "==> Node.js (o do repositório Raspberry Pi OS funciona em ARMv6)"
apt-get update
apt-get install -y nodejs npm git
node -v
# As dependências (tough-cookie do bot do Telegram) exigem Node 16+.
# A imagem "Legacy" (Bullseye) traz Node 12: o bot instalava mas falhava ao arrancar.
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 16 ]; then
    echo "❌ Node.js $(node -v 2>/dev/null) é demasiado antigo (é preciso 16 ou mais recente)."
    echo "   Grava no cartão o Raspberry Pi OS Lite 32-bit atual (não a versão Legacy) e corre de novo."
    exit 1
fi

echo "==> Swap de 512 MB (o npm install precisa de memória no Zero W)"
if [ -f /etc/dphys-swapfile ]; then
    sed -i 's/^CONF_SWAPSIZE=.*/CONF_SWAPSIZE=512/' /etc/dphys-swapfile
    systemctl --no-block restart dphys-swapfile || true
fi

echo "==> Dependências"
sudo -u "$BOT_USER" bash -c "cd '$BOT_DIR' && npm install --omit=dev --no-audit --no-fund"
# O npm por vezes reescreve o package-lock.json; repõe-o para não bloquear o git pull
[ -d "$BOT_DIR/.git" ] && sudo -u "$BOT_USER" git -C "$BOT_DIR" checkout -- package-lock.json 2>/dev/null || true
sudo -u "$BOT_USER" node --check "$BOT_DIR/bot.js"

echo "==> Permissões dos ficheiros com passwords"
chmod 600 "$BOT_DIR/accounts.json" "$BOT_DIR/.env"
mkdir -p "$BOT_DIR/data"
chown -R "$BOT_USER":"$BOT_USER" "$BOT_DIR"

echo "==> Desativar poupança de energia do Wi-Fi (causa principal de quedas no Zero W)"
cat > /etc/systemd/system/wifi-powersave-off.service <<EOF
[Unit]
Description=Desativa power save do Wi-Fi
After=sys-subsystem-net-devices-wlan0.device
Wants=sys-subsystem-net-devices-wlan0.device

[Service]
Type=oneshot
ExecStart=/sbin/iw dev wlan0 set power_save off
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
apt-get install -y iw
systemctl enable wifi-powersave-off.service || true
systemctl --no-block start wifi-powersave-off.service || true
# No Bookworm o NetworkManager volta a ligar a poupança de energia quando o Wi-Fi religa
if [ -d /etc/NetworkManager/conf.d ]; then
    NM_CONF=/etc/NetworkManager/conf.d/wifi-powersave-off.conf
    # Só recarrega se mudou: o reload pode cortar o Wi-Fi (e a sessão SSH) por uns segundos
    if ! grep -qs 'wifi.powersave = 2' "$NM_CONF"; then
        printf '[connection]\nwifi.powersave = 2\n' > "$NM_CONF"
        systemctl --no-block reload NetworkManager || true
    fi
fi

echo "==> Watchdog de hardware (reinicia o Pi se o sistema bloquear)"
CONFIG_TXT=/boot/firmware/config.txt
[ -f "$CONFIG_TXT" ] || CONFIG_TXT=/boot/config.txt
grep -q '^dtparam=watchdog=on' "$CONFIG_TXT" || echo 'dtparam=watchdog=on' >> "$CONFIG_TXT"
mkdir -p /etc/systemd/system.conf.d
cat > /etc/systemd/system.conf.d/watchdog.conf <<EOF
[Manager]
RuntimeWatchdogSec=15
RebootWatchdogSec=2min
EOF

echo "==> Limitar logs (poupa o cartão SD)"
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/steambot.conf <<EOF
[Journal]
SystemMaxUse=50M
EOF
systemctl --no-block restart systemd-journald

echo "==> Serviço do bot"
sed -e "s#/home/pi/SteamBot#$BOT_DIR#g" -e "s#^User=.*#User=$BOT_USER#" \
    "$BOT_DIR/steambot.service" > /etc/systemd/system/steambot.service
systemctl daemon-reload
systemctl enable systemd-time-wait-sync.service || true
systemctl enable steambot.service
# --no-block: não fica à espera do relógio (time-sync), que podia bloquear a instalação
systemctl --no-block restart steambot.service

echo "==> Atualizações automáticas a partir do GitHub (de 6 em 6 horas)"
chmod +x "$BOT_DIR/update.sh"
if [ -d "$BOT_DIR/.git" ]; then
    cat > /etc/systemd/system/steambot-update.service <<EOF
[Unit]
Description=Atualiza o SteamBot a partir do GitHub
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash -c 'runuser -u $BOT_USER -- "$BOT_DIR/update.sh"; rc=\$\$?; if [ \$\$rc -eq 0 ]; then systemctl --no-block restart steambot.service; elif [ \$\$rc -ne 10 ]; then exit \$\$rc; fi'
EOF
    cat > /etc/systemd/system/steambot-update.timer <<EOF
[Unit]
Description=Procura atualizações do SteamBot de 6 em 6 horas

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
    echo "   (pasta sem git: atualizações automáticas desligadas)"
fi

echo
echo "✅ Instalado. Logs: journalctl -u steambot -f"
echo "   (reinicia o Pi uma vez para ativar o watchdog de hardware: sudo reboot)"
