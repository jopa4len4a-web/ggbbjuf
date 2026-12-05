# tg_cli — консольный клиент личного Telegram-аккаунта (Telethon)

Отдельный инструмент, не связан с ботом/мини-приложением в корне репозитория и не входит в Docker-образ.
Нужен Python 3.9+.

```bash
pip install -r tools/tg_cli/requirements.txt
python tools/tg_cli/tg_cli.py login      # api_id/api_hash, телефон, код из Telegram (и пароль 2FA, если включён)
```

api_id/api_hash берутся из `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`, из `~/.tg_cli/credentials.json`
или запрашиваются при первом запуске. Сессия лежит в `~/.tg_cli/personal.session` (права 600),
повторно входить не нужно. Каталог меняется переменной `TG_CLI_HOME`.
**Файл сессии = полный доступ к аккаунту: не коммитьте и не передавайте.**

## Команды

```bash
python tools/tg_cli/tg_cli.py dialogs --type bots        # all|users|groups|bots|channels
python tools/tg_cli/tg_cli.py history @username --limit 30
python tools/tg_cli/tg_cli.py send @username "Привет"   # "-" вместо текста читает stdin
python tools/tg_cli/tg_cli.py buttons @somebot           # сообщения с кнопками
python tools/tg_cli/tg_cli.py click @somebot last --text "Меню"
python tools/tg_cli/tg_cli.py click @somebot 12345 --row 0 --col 1
python tools/tg_cli/tg_cli.py delete @username 101 102   # для всех; --local-only / --fallback-local
python tools/tg_cli/tg_cli.py                            # интерактивный режим (help внутри)
```

Чат можно указать как `@username`, числовой id, часть названия или `me` (Избранное).

## Заметки

* Inline-кнопки нажимаются через callback query, кнопки reply-клавиатуры отправляют свой текст.
  Ссылки, запрос телефона/геолокации и WebApp не нажимаются (осознанно).
* Удаляются только ваши сообщения. «Для всех» зависит от ограничений Telegram; результат
  проверяется повторным запросом, при отказе предлагается удалить только у себя.
* Сессия независима от `data/account.json` основного приложения.
* Одновременно один процесс на файл сессии (иначе «database is locked»).
