<div align="center">

# 🎮 SteamBot

### Farma horas na Steam 24/7, em várias contas, controlado pelo Telegram

![Node.js](https://img.shields.io/badge/Node.js-16%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-Zero%20W-C51A4A?style=for-the-badge&logo=raspberrypi&logoColor=white)
![Steam](https://img.shields.io/badge/Steam-Hour%20Booster-000000?style=for-the-badge&logo=steam&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)

**Liga e esquece.** O bot entra nas contas, farma os jogos, recupera de quedas de rede e atualiza-se sozinho.
Tu só abres o Telegram quando quiseres saber como está.

</div>

---

## ✨ Funcionalidades

<table>
<tr>
<td width="50%" valign="top">

### 🚀 Farm
- Até **32 jogos por conta**, em simultâneo
- **Várias contas** ao mesmo tempo
- Título personalizado *"a jogar: ..."*
- Estado do perfil: online, ausente, invisível...
- Modo **anti-ban** opcional (pausas e rotação)

</td>
<td width="50%" valign="top">

### 📱 Telegram
- Controlo total a partir do telemóvel
- Adiciona e remove **contas e jogos** à distância
- Vê as **horas acumuladas** em cada jogo
- Avisos de erros e pedidos de código
- Só responde a **utilizadores autorizados**

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🔐 Steam Guard
- **Sessão guardada**: os reinícios não pedem código
- Códigos **automáticos** com `shared_secret`
- Código pedido pelo Telegram quando é preciso
- Proteção contra códigos errados em ciclo

</td>
<td width="50%" valign="top">

### 🛡️ Fiabilidade
- **Reconexão automática** e deteção de ligações mortas
- **Watchdog** de hardware: reinicia o Pi se bloquear
- Ficheiros gravados de forma segura no cartão SD
- **Atualizações automáticas** a partir do GitHub, com reversão se algo falhar

</td>
</tr>
</table>

---

## ⚡ Instalação rápida

> Testado num **Raspberry Pi Zero W** com Raspberry Pi OS Lite (32-bit). Funciona em qualquer Linux com systemd.

**1. Clona o projeto**
```bash
git clone git@github.com:rNx1337k/SteamBot.git && cd SteamBot
```

**2. Cria o `.env`**
```env
TELEGRAM_TOKEN=token_do_@BotFather
AUTHORIZED_USERS=o_teu_id_do_@userinfobot
```

**3. Cria o `accounts.json`**
```json
{
  "accounts": [
    { "username": "conta1", "password": "password1", "games": [730, 440] }
  ]
}
```
> 💡 Também podes começar com `"accounts": []` e adicionar as contas depois pelo Telegram com `/addaccount`.

**4. Instala**
```bash
sudo bash install.sh
```

**5. Pronto!** Abre o teu bot no Telegram, carrega em **Start** e envia `/status`. 🎉

---

## 💬 Comandos do Telegram

<details open>
<summary><b>📊 Estado</b></summary>

| Comando | Descrição |
|---|---|
| `/status` | Estado de cada conta, RAM e tempo ligado |
| `/hours [conta\|all]` | Horas acumuladas em cada jogo |
| `/listgames` | Jogos de cada conta |

</details>

<details open>
<summary><b>🎮 Farm</b></summary>

| Comando | Descrição |
|---|---|
| `/start <conta\|all>` | Inicia o farm |
| `/stop <conta\|all>` | Para o farm |
| `/addgame <conta> <id...>` | Adiciona jogos (ex.: `/addgame conta1 730 440`) |
| `/removegame <conta> <id...>` | Remove jogos |
| `/title <conta\|all> <texto\|off>` | Título personalizado *"a jogar: ..."* |
| `/persona <conta\|all> <estado>` | `online` · `away` · `busy` · `snooze` · `invisible` · `offline` |
| `/kick <conta\|all>` | Expulsa outras sessões de jogo da conta |
| `/mod antiban` | Liga/desliga pausas e rotação a cada ~2h |

</details>

<details open>
<summary><b>👤 Contas e Steam Guard</b></summary>

| Comando | Descrição |
|---|---|
| `/addaccount <conta> <password> [secret]` | Adiciona uma conta (a mensagem é apagada logo) |
| `/removeaccount <conta> confirmar` | Remove uma conta e a sessão guardada |
| `/code <conta> <código>` | Envia um código Steam Guard |
| `/secret <conta> <shared_secret\|off>` | Ativa os códigos automáticos |
| `/restart <conta\|all>` | Força um novo login |

</details>

<details open>
<summary><b>⚙️ Sistema</b></summary>

| Comando | Descrição |
|---|---|
| `/update` | Atualiza o bot a partir do GitHub |
| `/help` | Lista de comandos |

</details>

> 💡 Os IDs dos jogos estão no link da loja Steam: `store.steampowered.com/app/`**`730`**`/` → CS2

---

## 🔄 Atualizações automáticas

```
 GitHub  ──►  Pi verifica de 6 em 6 h (ou /update)  ──►  testa o código novo  ──►  reinicia o bot
                                                            │
                                                            └── se tiver erros, volta à versão anterior
```

Recebes no Telegram: **🆕 Bot atualizado para: ...**

---

## 🛠️ Comandos úteis no Pi

```bash
journalctl -u steambot -f                 # logs em direto
sudo systemctl restart steambot           # reiniciar o bot
sudo systemctl status steambot            # estado do serviço
systemctl list-timers steambot-update     # próxima atualização automática
```

---

## 📁 Estrutura

| Ficheiro | Função |
|---|---|
| `bot.js` | O bot (Steam + Telegram) |
| `install.sh` | Instalador para o Raspberry Pi |
| `update.sh` | Atualização a partir do GitHub |
| `steambot.service` | Serviço systemd (arranca com o Pi) |
| `.env` 🔒 | Token do Telegram e utilizadores autorizados |
| `accounts.json` 🔒 | Contas Steam e jogos |
| `data/` 🔒 | Sessões guardadas |

> 🔒 **Privados:** contêm passwords e tokens. Ficam só no Pi e **nunca** são enviados para o GitHub.

---

<div align="center">

Feito para correr num 🍓 Raspberry Pi, sem parar.

</div>
