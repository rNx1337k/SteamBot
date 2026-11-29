# SteamBot

Bot que farma horas de jogo na Steam em várias contas ao mesmo tempo e é controlado pelo Telegram. Foi pensado para correr 24/7 num Raspberry Pi Zero W.

## Funcionalidades

- Farma até 32 jogos por conta, em várias contas em simultâneo
- Controlo total pelo Telegram (só para utilizadores autorizados)
- Guarda a sessão de cada conta: os reinícios não pedem Steam Guard
- Códigos Steam Guard automáticos com `shared_secret` (opcional)
- Reconexão automática e watchdog para quedas de rede
- Atualiza-se sozinho a partir do GitHub

## Instalação (Raspberry Pi)

1. Copia o projeto para o Pi (ex.: `/home/steambot`).
2. Cria o ficheiro `.env`:
   ```
   TELEGRAM_TOKEN=token_do_@BotFather
   AUTHORIZED_USERS=o_teu_id_do_@userinfobot
   ```
3. Cria o ficheiro `accounts.json`:
   ```json
   {
     "accounts": [
       { "username": "conta1", "password": "password1", "games": [730, 440] }
     ]
   }
   ```
   As contas também podem ser adicionadas mais tarde pelo Telegram com `/addaccount`.
4. Corre o instalador:
   ```bash
   sudo bash install.sh
   ```
5. Abre o teu bot no Telegram, carrega em **Start** e envia `/status`.

## Comandos do Telegram

| Comando | O que faz |
|---|---|
| `/status` | Estado das contas e do boost |
| `/start <conta\|all>` / `/stop <conta\|all>` | Inicia / para o boost |
| `/addaccount <conta> <password> [shared_secret]` | Adiciona uma conta |
| `/removeaccount <conta> confirmar` | Remove uma conta |
| `/addgame <conta> <id...>` / `/removegame <conta> <id...>` | Adiciona / remove jogos |
| `/listgames` | Lista os jogos de cada conta |
| `/hours [conta\|all]` | Horas acumuladas em cada jogo |
| `/code <conta> <código>` | Envia um código Steam Guard |
| `/secret <conta> <shared_secret\|off>` | Ativa os códigos automáticos |
| `/persona <conta\|all> <estado>` | Estado do perfil (online, away, invisible...) |
| `/title <conta\|all> <texto\|off>` | Título personalizado "a jogar" |
| `/kick <conta\|all>` | Expulsa outras sessões de jogo |
| `/restart <conta\|all>` | Força novo login |
| `/mod antiban` | Pausa e rotação de jogos a cada ~2h |
| `/update` | Atualiza o bot a partir do GitHub |
| `/help` | Lista de comandos |

## Atualizações

O Pi procura uma versão nova de 6 em 6 horas e reinicia o bot sozinho. Para atualizar na hora, envia `/update` no Telegram. Se a versão nova tiver erros, o bot volta automaticamente à anterior.

## Comandos úteis no Pi

```bash
journalctl -u steambot -f          # ver os logs em direto
sudo systemctl restart steambot    # reiniciar o bot
sudo systemctl status steambot     # estado do serviço
```

## Ficheiros privados

O `.env`, o `accounts.json`, o `boosting.json` e a pasta `data/` (sessões guardadas) contêm passwords e tokens. Ficam só no Pi e **nunca** vão para o GitHub.
