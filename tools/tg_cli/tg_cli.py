#!/usr/bin/env python3
"""tg_cli — консольный клиент личного Telegram-аккаунта (Telethon).

Умеет:
  * показывать диалоги (личные чаты, группы, боты, каналы);
  * читать историю выбранного чата;
  * отправлять текстовые сообщения от вашего имени;
  * нажимать inline-кнопки (callback) и кнопки reply-клавиатуры;
  * удалять свои сообщения (для всех, если Telegram позволяет).

Сессия хранится локально (по умолчанию ~/.tg_cli), повторно входить не нужно.
Подробности и примеры — в README.md рядом со скриптом.
Требуется Python 3.9+ и telethon>=1.40,<2.
"""
from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import os
import sqlite3
import sys
from pathlib import Path

try:
    from telethon import TelegramClient, errors, types
    from telethon.utils import get_display_name
except ImportError:  # pragma: no cover
    sys.exit("Не установлена библиотека telethon. Выполните: pip install -r requirements.txt")

# --------------------------------------------------------------------------
# Настройки и хранилище (всё вне репозитория, права 600/700)
# --------------------------------------------------------------------------
HOME = Path(os.environ.get("TG_CLI_HOME") or (Path.home() / ".tg_cli"))
SESSION_BASE = HOME / "personal"          # Telethon сам добавит ".session"
CRED_FILE = HOME / "credentials.json"
MAX_TEXT = 4096                           # лимит Telegram на длину сообщения

KIND_FILTER = {"all": None, "users": "user", "groups": "group", "bots": "bot", "channels": "channel"}
KIND_LABEL = {"user": "чат", "group": "группа", "bot": "бот", "channel": "канал"}
BUTTON_LABEL = {"inline": "inline", "reply": "reply-клавиатура", "url": "ссылка", "other": "не поддерживается"}

_CONTROL = {c: None for c in list(range(0, 32)) + [127] + list(range(0x80, 0xA0)) if c not in (9, 10)}


class CliError(Exception):
    """Понятная пользователю ошибка (без traceback)."""


# --------------------------------------------------------------------------
# Вспомогательное
# --------------------------------------------------------------------------
def clean(text: str) -> str:
    """Убирает управляющие символы/ANSI-escape из чужого текста перед выводом в терминал."""
    return (text or "").translate(_CONTROL)


def one_line(text: str, limit: int = 60) -> str:
    text = " ".join(clean(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def ensure_home() -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(HOME, 0o700)
    except OSError:
        pass


def write_private(path: Path, data: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        file.write(data)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


async def confirm(question: str, assume_yes: bool = False) -> bool:
    if assume_yes:
        return True
    try:
        answer = await asyncio.to_thread(input, f"{question} [y/N]: ")
    except EOFError:
        return False
    return answer.strip().lower() in ("y", "yes", "д", "да")


def split_text(text: str, limit: int = MAX_TEXT) -> list[str]:
    """Режет длинный текст на части ≤ limit, стараясь по переводам строк."""
    parts: list[str] = []
    while len(text) > limit:
        cut = text.rfind("\n", 0, limit)
        if cut < limit // 2:
            cut = limit
        parts.append(text[:cut])
        text = text[cut:].lstrip("\n")
    if text:
        parts.append(text)
    return parts


def describe_error(exc: Exception) -> str:
    if isinstance(exc, errors.FloodWaitError):
        return f"Telegram просит подождать {exc.seconds} сек. (FloodWait)"
    return f"Ошибка Telegram: {type(exc).__name__}: {exc}"


# --------------------------------------------------------------------------
# Авторизация и сессия
# --------------------------------------------------------------------------
def load_credentials() -> tuple[int, str]:
    """api_id/api_hash: переменные окружения -> credentials.json -> интерактивный ввод."""
    api_id = os.environ.get("TELEGRAM_API_ID", "").strip()
    api_hash = os.environ.get("TELEGRAM_API_HASH", "").strip()
    if not (api_id and api_hash) and CRED_FILE.exists():
        try:
            data = json.loads(CRED_FILE.read_text(encoding="utf-8"))
            api_id = api_id or str(data.get("api_id", ""))
            api_hash = api_hash or str(data.get("api_hash", ""))
        except (OSError, ValueError):
            pass
    if not (api_id.isdigit() and len(api_hash) == 32):
        print("Нужны api_id и api_hash: https://my.telegram.org → API development tools.")
        api_id = input("api_id: ").strip()
        api_hash = getpass.getpass("api_hash (ввод скрыт): ").strip()
        if not (api_id.isdigit() and len(api_hash) == 32):
            raise CliError("api_id должен быть числом, а api_hash — строкой из 32 символов")
        if input(f"Сохранить в {CRED_FILE} (права 600)? [y/N]: ").strip().lower() in ("y", "yes", "д", "да"):
            write_private(CRED_FILE, json.dumps({"api_id": int(api_id), "api_hash": api_hash}))
    return int(api_id), api_hash


async def open_client() -> TelegramClient:
    """Подключается; если сессии нет — запрашивает телефон, код из Telegram и (при необходимости) пароль 2FA."""
    ensure_home()
    api_id, api_hash = load_credentials()
    client = TelegramClient(str(SESSION_BASE), api_id, api_hash,
                            device_model="tg_cli", system_version="CLI", app_version="1.0")
    await client.start(
        phone=lambda: os.environ.get("TELEGRAM_PHONE") or input("Номер телефона (+79991234567): ").strip(),
        code_callback=lambda: input("Код из Telegram: ").strip(),
        password=lambda: getpass.getpass("Пароль двухфакторной защиты (ввод скрыт): "),
    )
    try:
        os.chmod(f"{SESSION_BASE}.session", 0o600)
    except OSError:
        pass
    return client


# --------------------------------------------------------------------------
# Форматирование вывода
# --------------------------------------------------------------------------
def dialog_kind(dialog) -> str:
    entity = dialog.entity
    if dialog.is_user:
        return "bot" if getattr(entity, "bot", False) else "user"
    if dialog.is_group:
        return "group"
    return "channel"


def print_dialogs(dialogs) -> None:
    if not dialogs:
        print("(диалогов не найдено)")
        return
    width = max(len(str(len(dialogs))), 1)
    print(f"{'#':>{width}}  {'тип':<7} {'непрочит.':>9}  {'id':>15}  название")
    for number, dialog in enumerate(dialogs, 1):
        name = clean(dialog.name or "(без названия)")
        if getattr(dialog.entity, "is_self", False):
            name += "  [Избранное]"
        print(f"{number:>{width}}  {KIND_LABEL[dialog_kind(dialog)]:<7} {dialog.unread_count:>9}  {dialog.id:>15}  {name}")


def sender_name(message, chat_title: str) -> str:
    if message.out:
        return "Я"
    sender = message.sender
    if sender is not None:
        return get_display_name(sender) or f"id{message.sender_id}"
    if message.post or message.sender_id is None:
        return chat_title
    return f"id{message.sender_id}"


def media_tag(message) -> str:
    if not message.media or isinstance(message.media, types.MessageMediaWebPage):
        return ""
    if message.sticker:
        return "[стикер]"
    if message.voice:
        return "[голосовое]"
    if message.video_note:
        return "[видеокружок]"
    if message.gif:
        return "[gif]"
    if message.video:
        return "[видео]"
    if message.audio:
        return "[аудио]"
    if message.photo:
        return "[фото]"
    if message.poll:
        return "[опрос]"
    if message.document:
        name = getattr(message.file, "name", None) or "без имени"
        return f"[файл: {clean(name)}]"
    return "[вложение]"


def button_kind(button) -> str:
    raw = button.button
    if isinstance(raw, types.KeyboardButtonCallback):
        return "inline"
    if isinstance(raw, (types.KeyboardButtonUrl, types.KeyboardButtonUrlAuth)):
        return "url"
    if isinstance(raw, types.KeyboardButton):
        return "reply"
    return "other"          # запрос телефона/геолокации, WebApp, switch-inline и т.п.


def format_buttons(buttons) -> list[str]:
    lines = []
    for i, row in enumerate(buttons):
        for j, button in enumerate(row):
            kind = BUTTON_LABEL[button_kind(button)]
            url = f" → {clean(button.url)}" if getattr(button, "url", None) else ""
            lines.append(f"  [{i},{j}] {clean(button.text)}  ({kind}){url}")
    return lines


def format_message(message, buttons, chat_title: str) -> str:
    when = message.date.astimezone().strftime("%d.%m.%Y %H:%M") if message.date else "--"
    flags = []
    if message.fwd_from:
        flags.append("переслано")
    if message.reply_to_msg_id:
        flags.append(f"в ответ на #{message.reply_to_msg_id}")
    if message.edit_date:
        flags.append("изменено")
    head = f"#{message.id}  {when}  {clean(sender_name(message, chat_title))}"
    if flags:
        head += f"  ({', '.join(flags)})"

    body: list[str] = []
    text = clean(message.raw_text or "")
    if text:
        body.extend(text.splitlines())
    tag = media_tag(message)
    if tag:
        body.append(tag)
    if message.action and not text:
        body.append(f"[служебное: {type(message.action).__name__}]")
    if buttons:
        body.append("кнопки:")
        body.extend(format_buttons(buttons))
    if not body:
        body.append("(пусто)")
    return head + "\n" + "\n".join("    " + line for line in body)


# --------------------------------------------------------------------------
# Поиск чата
# --------------------------------------------------------------------------
async def resolve_chat(client, ref: str):
    """Чат по @username, ссылке, телефону, числовому id, «me» или части названия."""
    ref = ref.strip()
    if not ref:
        raise CliError("Не указан чат")
    low = ref.lower()
    if low in ("me", "self", "saved", "избранное"):
        return await client.get_entity("me")
    is_phone = ref.startswith("+") and ref[1:].isdigit()
    if ref.startswith("@") or "t.me/" in low or is_phone:
        try:
            return await client.get_entity(ref)
        except (ValueError, errors.RPCError) as exc:
            raise CliError(f"Не удалось найти «{ref}»: {exc}") from exc
    if ref.lstrip("-").isdigit():
        wanted = int(ref)
        async for dialog in client.iter_dialogs():
            if dialog.id == wanted:
                return dialog.entity
        try:
            return await client.get_entity(wanted)
        except (ValueError, errors.RPCError) as exc:
            raise CliError(f"Чат с id {wanted} не найден: {exc}") from exc
    exact, partial = [], []
    async for dialog in client.iter_dialogs():
        name = (dialog.name or "").lower()
        if name == low:
            exact.append(dialog)
        elif low in name:
            partial.append(dialog)
    found = exact or partial
    if not found:
        raise CliError(f"Чат «{ref}» не найден среди ваших диалогов")
    if len(found) > 1:
        names = "\n".join(f"  {d.id}  {clean(d.name)}" for d in found[:10])
        raise CliError(f"Найдено несколько чатов, укажите id:\n{names}")
    return found[0].entity


# --------------------------------------------------------------------------
# Операции
# --------------------------------------------------------------------------
async def collect_dialogs(client, kind: str = "all", limit: int | None = 50):
    wanted = KIND_FILTER[kind]
    result = []
    async for dialog in client.iter_dialogs():
        if wanted is None or dialog_kind(dialog) == wanted:
            result.append(dialog)
            if limit and len(result) >= limit:
                break
    return result


async def cmd_history(client, entity, limit: int = 20, search: str | None = None, mark_read: bool = False):
    title = get_display_name(entity) or "чат"
    messages = [m async for m in client.iter_messages(entity, limit=limit, search=search)]
    if not messages:
        print("(сообщений нет)")
        return []
    print(f"── {clean(title)} · показано сообщений: {len(messages)} (старые сверху) ──")
    for message in reversed(messages):
        buttons = await message.get_buttons() if message.reply_markup else None
        print(format_message(message, buttons, title))
    if mark_read:
        await client.send_read_acknowledge(entity, messages[0])
        print("(отмечено как прочитанное)")
    return messages


async def cmd_send(client, entity, text: str, reply_to: int | None = None, parse_mode: str | None = None):
    if not text.strip():
        raise CliError("Пустое сообщение")
    sent = None
    for part in split_text(text):
        sent = await client.send_message(entity, part, reply_to=reply_to, parse_mode=parse_mode)
        reply_to = None            # на исходное сообщение отвечаем только первой частью
        print(f"✓ отправлено, id={sent.id}")
    return sent


async def find_button_messages(client, entity, scan: int = 30):
    """Сообщения с кнопками среди последних `scan` (новые первыми)."""
    found = []
    async for message in client.iter_messages(entity, limit=scan):
        if message.reply_markup:
            buttons = await message.get_buttons()
            if buttons:
                found.append((message, buttons))
    return found


async def cmd_buttons(client, entity, scan: int = 30):
    title = get_display_name(entity) or "чат"
    found = await find_button_messages(client, entity, scan)
    if not found:
        print(f"(среди последних {scan} сообщений кнопок нет)")
        return
    print("── сообщения с кнопками (новые сверху) ──")
    for message, buttons in found:
        print(format_message(message, buttons, title))
    print("\nНажать: click <чат> <id|last> --row R --col C   или   --text \"надпись\"")


def _pick_button(buttons, row, col, text):
    if text is not None:
        flat = [(i, j, b) for i, r in enumerate(buttons) for j, b in enumerate(r)]
        matches = [x for x in flat if x[2].text == text] or \
                  [x for x in flat if text.lower() in (x[2].text or "").lower()]
        if not matches:
            raise CliError(f"Кнопка «{text}» не найдена")
        if len(matches) > 1:
            variants = ", ".join(f"[{i},{j}] {clean(b.text)}" for i, j, b in matches)
            raise CliError(f"Под «{text}» подходит несколько кнопок: {variants}. Укажите --row/--col")
        return matches[0]
    if row is None or col is None:
        raise CliError("Укажите --row и --col либо --text")
    try:
        return row, col, buttons[row][col]
    except IndexError as exc:
        raise CliError(f"Нет кнопки [{row},{col}]") from exc


async def cmd_click(client, entity, msg_ref: str, row=None, col=None, text=None, wait: float = 1.5):
    if str(msg_ref).lower() == "last":
        found = await find_button_messages(client, entity)
        if not found:
            raise CliError("В последних сообщениях нет кнопок")
        message, buttons = found[0]
    else:
        if not str(msg_ref).isdigit():
            raise CliError("Сообщение — это число (id) или слово last")
        message = await client.get_messages(entity, ids=int(msg_ref))
        if not message:
            raise CliError(f"Сообщение #{msg_ref} не найдено")
        buttons = await message.get_buttons()
        if not buttons:
            raise CliError(f"У сообщения #{msg_ref} нет кнопок")

    i, j, button = _pick_button(buttons, row, col, text)
    kind = button_kind(button)
    label = clean(button.text)
    if kind == "url":
        raise CliError(f"«{label}» — ссылка, скрипт её не открывает: {clean(getattr(button, 'url', '') or '(адрес скрыт)')}")
    if kind == "other":
        raise CliError(f"Кнопка «{label}» этого типа не поддерживается (запрос телефона/геолокации, WebApp и т.п.)")
    if getattr(button.button, "requires_password", False):
        raise CliError(f"Кнопка «{label}» требует пароль 2FA — не поддерживается")

    print(f"Нажимаю [{i},{j}] «{label}» ({BUTTON_LABEL[kind]}) в сообщении #{message.id}")
    answer = await message.click(i, j)
    if kind == "inline":
        if answer is None:
            print("Бот не прислал ответ на нажатие (так бывает, если он просто отредактировал сообщение).")
        else:
            if getattr(answer, "message", None):
                print(f"Ответ бота{' (alert)' if answer.alert else ''}: {clean(answer.message)}")
            if getattr(answer, "url", None):
                print(f"Ссылка от бота (не открываю): {clean(answer.url)}")
    else:
        print("✓ текст кнопки отправлен в чат как сообщение")
    if wait > 0:
        await asyncio.sleep(wait)
        print()
        await cmd_history(client, entity, limit=3)


async def _try_delete(client, entity, ids, revoke: bool):
    """Пытается удалить и возвращает id сообщений, которые остались (проверка по факту)."""
    try:
        await client.delete_messages(entity, ids, revoke=revoke)
    except errors.RPCError as exc:
        print(f"  {describe_error(exc)}")
    remaining = await client.get_messages(entity, ids=ids)
    return [m.id for m in remaining if m]


async def cmd_delete(client, entity, ids, revoke: bool = True, fallback_local: bool = False, assume_yes: bool = False):
    messages = await client.get_messages(entity, ids=ids)
    if not isinstance(messages, list):
        messages = [messages]
    own = []
    for mid, message in zip(ids, messages):
        if message is None:
            print(f"  #{mid}: не найдено (возможно, уже удалено) — пропускаю")
        elif not message.out:
            print(f"  #{mid}: это не ваше сообщение — пропускаю")
        else:
            own.append(message)
    if not own:
        return 0

    print("Будут удалены " + ("у всех" if revoke else "только у вас") + ":")
    for message in own:
        print(f"  #{message.id}  {message.date.astimezone():%d.%m.%Y %H:%M}  {one_line(message.raw_text or media_tag(message))}")
    if not await confirm("Удалить?", assume_yes):
        print("Отменено.")
        return 0

    own_ids = [m.id for m in own]
    left = await _try_delete(client, entity, own_ids, revoke)
    if not left:
        print(f"✓ удалено сообщений: {len(own_ids)}" + (" (для всех)" if revoke else " (только у вас)"))
        return len(own_ids)

    if revoke:
        print(f"⚠ Не удалось удалить для всех: {left}. Возможно, прошло слишком много времени или чат не разрешает.")
        if fallback_local or (not assume_yes and await confirm("Удалить их только у себя?")):
            left = await _try_delete(client, entity, left, False)
    done = len(own_ids) - len(left)
    if left:
        print(f"⚠ Остались неудалёнными: {left}")
    if done:
        print(f"✓ удалено: {done}")
    return done


# --------------------------------------------------------------------------
# Интерактивный режим
# --------------------------------------------------------------------------
HELP = """Команды (чат выбирается один раз, дальше работаете внутри него):
  ls [users|groups|bots|channels]   список диалогов с номерами
  open <№|id|@user|название>        выбрать чат и показать последние сообщения
  hist [N]                          последние N сообщений (по умолчанию 20)
  send <текст>                      отправить сообщение
  reply <id> <текст>                ответить на сообщение
  btns                              показать сообщения с кнопками
  click <id|last> <ряд> <кол>       нажать кнопку по координатам [ряд,кол]
  press <id|last> <надпись>         нажать кнопку по её тексту
  del [-l] <id> [id ...]            удалить свои сообщения (-l — только у себя)
  help                              эта справка
  quit                              выход"""


async def shell(client) -> None:
    state = {"entity": None, "dialogs": []}

    def need_chat():
        if state["entity"] is None:
            raise CliError("Сначала выберите чат: ls, затем open <№>")
        return state["entity"]

    print(HELP)
    while True:
        title = clean(get_display_name(state["entity"])) if state["entity"] else "—"
        try:
            line = (await asyncio.to_thread(input, f"[{title}]> ")).strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return
        if not line:
            continue
        cmd, _, rest = line.partition(" ")
        cmd, rest = cmd.lower(), rest.strip()
        try:
            if cmd in ("q", "quit", "exit"):
                return
            elif cmd in ("help", "?"):
                print(HELP)
            elif cmd == "ls":
                kind = rest or "all"
                if kind not in KIND_FILTER:
                    raise CliError(f"Тип: {', '.join(KIND_FILTER)}")
                state["dialogs"] = await collect_dialogs(client, kind, limit=100)
                print_dialogs(state["dialogs"])
            elif cmd == "open":
                if rest.isdigit() and 1 <= int(rest) <= len(state["dialogs"]):
                    state["entity"] = state["dialogs"][int(rest) - 1].entity
                else:
                    state["entity"] = await resolve_chat(client, rest)
                await cmd_history(client, state["entity"], 15)
            elif cmd in ("hist", "h"):
                await cmd_history(client, need_chat(), int(rest) if rest.isdigit() else 20)
            elif cmd == "send":
                await cmd_send(client, need_chat(), rest)
            elif cmd == "reply":
                mid, _, text = rest.partition(" ")
                if not mid.isdigit():
                    raise CliError("Формат: reply <id> <текст>")
                await cmd_send(client, need_chat(), text.strip(), reply_to=int(mid))
            elif cmd in ("btns", "buttons"):
                await cmd_buttons(client, need_chat())
            elif cmd == "click":
                parts = rest.split()
                if len(parts) != 3 or not (parts[1].isdigit() and parts[2].isdigit()):
                    raise CliError("Формат: click <id|last> <ряд> <кол>")
                await cmd_click(client, need_chat(), parts[0], row=int(parts[1]), col=int(parts[2]))
            elif cmd == "press":
                ref, _, label = rest.partition(" ")
                if not ref or not label.strip():
                    raise CliError("Формат: press <id|last> <надпись кнопки>")
                await cmd_click(client, need_chat(), ref, text=label.strip())
            elif cmd in ("del", "delete"):
                parts = rest.split()
                local = bool(parts) and parts[0] in ("-l", "--local")
                if local:
                    parts = parts[1:]
                if not parts or not all(p.isdigit() for p in parts):
                    raise CliError("Формат: del [-l] <id> [id ...]")
                await cmd_delete(client, need_chat(), [int(p) for p in parts], revoke=not local)
            else:
                print("Неизвестная команда. help — справка.")
        except CliError as exc:
            print(f"Ошибка: {exc}")
        except errors.RPCError as exc:
            print(describe_error(exc))


# --------------------------------------------------------------------------
# CLI (подкоманды)
# --------------------------------------------------------------------------
async def h_login(client, args):
    me = await client.get_me()
    print(f"✓ Вход выполнен: {clean(get_display_name(me))} (id {me.id}). Сессия: {SESSION_BASE}.session")


async def h_whoami(client, args):
    me = await client.get_me()
    username = f"@{me.username}" if me.username else "—"
    print(f"{clean(get_display_name(me))}  {username}  id={me.id}")


async def h_logout(client, args):
    if not await confirm("Завершить сессию на серверах Telegram и удалить локальный файл?", args.yes):
        print("Отменено.")
        return
    await client.log_out()
    print("✓ Выход выполнен, сессия удалена.")


async def h_dialogs(client, args):
    print_dialogs(await collect_dialogs(client, args.type, args.limit))


async def h_history(client, args):
    await cmd_history(client, await resolve_chat(client, args.chat), args.limit, args.search, args.mark_read)


async def h_send(client, args):
    text = sys.stdin.read() if args.text == "-" else args.text
    mode = None if args.parse_mode == "none" else args.parse_mode
    await cmd_send(client, await resolve_chat(client, args.chat), text, args.reply_to, mode)


async def h_buttons(client, args):
    await cmd_buttons(client, await resolve_chat(client, args.chat), args.scan)


async def h_click(client, args):
    await cmd_click(client, await resolve_chat(client, args.chat), args.msg,
                    row=args.row, col=args.col, text=args.text, wait=args.wait)


async def h_delete(client, args):
    await cmd_delete(client, await resolve_chat(client, args.chat), args.ids,
                     revoke=not args.local_only, fallback_local=args.fallback_local, assume_yes=args.yes)


async def h_shell(client, args):
    await shell(client)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="tg_cli",
        description="Консольный клиент личного Telegram-аккаунта. Без подкоманды запускается интерактивный режим.")
    sub = parser.add_subparsers(dest="cmd")

    def add(name, func, help_text):
        p = sub.add_parser(name, help=help_text)
        p.set_defaults(func=func)
        return p

    add("login", h_login, "войти и сохранить сессию")
    add("whoami", h_whoami, "показать, под кем вы вошли")
    p = add("logout", h_logout, "завершить сессию и удалить локальный файл")
    p.add_argument("-y", "--yes", action="store_true", help="не спрашивать подтверждение")

    p = add("dialogs", h_dialogs, "список диалогов")
    p.add_argument("--type", choices=list(KIND_FILTER), default="all", help="фильтр по типу")
    p.add_argument("--limit", type=int, default=50, help="сколько показать (по умолчанию 50)")

    p = add("history", h_history, "история сообщений чата")
    p.add_argument("chat", help="@username, id, часть названия, me")
    p.add_argument("--limit", type=int, default=20)
    p.add_argument("--search", help="показать только сообщения с этим текстом")
    p.add_argument("--mark-read", action="store_true", help="отметить чат прочитанным")

    p = add("send", h_send, "отправить сообщение от вашего имени")
    p.add_argument("chat")
    p.add_argument("text", help="текст сообщения; «-» — прочитать из stdin")
    p.add_argument("--reply-to", type=int, metavar="ID", help="ответить на сообщение")
    p.add_argument("--parse-mode", choices=["none", "md", "html"], default="none",
                   help="разметка (по умолчанию текст отправляется как есть)")

    p = add("buttons", h_buttons, "показать сообщения с кнопками")
    p.add_argument("chat")
    p.add_argument("--scan", type=int, default=30, help="сколько последних сообщений просмотреть")

    p = add("click", h_click, "нажать кнопку (inline или reply-клавиатуры)")
    p.add_argument("chat")
    p.add_argument("msg", help="id сообщения с кнопками или слово last")
    p.add_argument("--row", type=int)
    p.add_argument("--col", type=int)
    p.add_argument("--text", help="выбрать кнопку по надписи вместо --row/--col")
    p.add_argument("--wait", type=float, default=1.5, help="сколько секунд ждать ответ бота (0 — не показывать)")

    p = add("delete", h_delete, "удалить свои сообщения")
    p.add_argument("chat")
    p.add_argument("ids", type=int, nargs="+", help="id сообщений")
    p.add_argument("--local-only", action="store_true", help="удалить только у себя, а не у всех")
    p.add_argument("--fallback-local", action="store_true",
                   help="если для всех удалить нельзя — удалить хотя бы у себя")
    p.add_argument("-y", "--yes", action="store_true", help="не спрашивать подтверждение")

    add("shell", h_shell, "интерактивный режим (то же, что запуск без команды)")
    return parser


async def run(func, args) -> None:
    client = await open_client()
    try:
        await func(client, args)
    finally:
        await client.disconnect()


def main() -> None:
    args = build_parser().parse_args()
    func = getattr(args, "func", None) or h_shell
    try:
        asyncio.run(run(func, args))
    except KeyboardInterrupt:
        print()
        sys.exit(130)
    except CliError as exc:
        sys.exit(f"Ошибка: {exc}")
    except errors.RPCError as exc:
        sys.exit(describe_error(exc))
    except sqlite3.OperationalError as exc:
        if "locked" in str(exc).lower():
            sys.exit("Файл сессии занят другим запущенным tg_cli — закройте его и повторите.")
        raise


if __name__ == "__main__":
    main()
