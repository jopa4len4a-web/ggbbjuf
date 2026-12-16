"""Telegram-аккаунт (Telethon), который активирует чеки."""
import asyncio
import base64
import json
import logging
import os
import re
import time

from .cheques import Result, parse_link, parse_reply

log = logging.getLogger("account")


class AccountError(Exception):
    pass


class Account:
    REPLY_TIMEOUT = 25
    QUIET_AFTER_TIMEOUT = 90   # чтобы запоздалый ответ не приписался следующему чеку
    # Полный обход истории: не ограничиваемся последними диалогами/сообщениями.

    def __init__(self, config):
        self.config = config
        self.path = config.data_dir / "account.json"
        self.client = None
        self.me = None
        self.error = ""
        self._pending = None
        self._lock = asyncio.Lock()
        self._quiet_until = {}
        self.sweep_on = lambda: True  # main.py подставляет настройку из админки
        self.on_large_cheque = None   # main.py подставит bot.large_cheque

    # ---------- сессия ----------
    def _load(self):
        try:
            return json.loads(self.path.read_text())
        except (OSError, ValueError):
            if self.config.session_string and self.config.api_id:
                return {"api_id": self.config.api_id, "api_hash": self.config.api_hash,
                        "session": self.config.session_string}
            return None

    def _save(self, data):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as file:
            json.dump(data, file)
        os.replace(tmp, self.path)

    def _make_client(self, api_id, api_hash, session=""):
        try:
            from telethon import TelegramClient
            from telethon.sessions import StringSession
        except ImportError as exc:
            raise AccountError("Библиотека telethon не установлена") from exc
        return TelegramClient(StringSession(session), int(api_id), api_hash,
                              device_model="TwaragaSwap", system_version="Server")

    @property
    def ready(self):
        return bool(self.client and self.me and self.client.is_connected())

    def status(self):
        return {"connected": self.ready, "name": self.me or "", "error": self.error,
                "pending": self._pending["step"] if self._pending else "",
                "has_api": bool(self.config.api_id and self.config.api_hash)}

    async def start(self):
        data = self._load()
        if not data:
            return
        try:
            client = self._make_client(data["api_id"], data["api_hash"], data["session"])
            await client.connect()
            if not await client.is_user_authorized():
                await client.disconnect()
                raise AccountError("Сессия аккаунта больше не действует, подключите заново")
            await self._adopt(client)
        except Exception as exc:
            self.error = str(exc)[:200]
            log.error("Аккаунт не подключён: %s", exc)

    async def _adopt(self, client):
        user = await client.get_me()
        if getattr(user, "bot", False):
            raise AccountError("Нужен обычный аккаунт, а не бот")
        self.client = client
        self.me = f"@{user.username}" if user.username else (user.first_name or str(user.id))
        self.error = ""
        self._register_watcher(client)

    # ---------- слушатель чеков во всех чатах привязанного аккаунта ----------
    def _register_watcher(self, client):
        """Слушает новые и изменённые входящие сообщения во всех доступных чатах.
        URL инлайн-кнопок читаем из самого сообщения; нажимать кнопки не требуется."""
        try:
            from telethon import events
        except ImportError:
            log.exception("Telethon events недоступен: watcher не запущен")
            return

        async def _watch(event):
            try:
                await self._handle_new_message(event)
            except Exception:
                log.exception("Watcher: ошибка обработки сообщения")

        client.add_event_handler(_watch, events.NewMessage(incoming=True))
        client.add_event_handler(_watch, events.MessageEdited(incoming=True))
        log.info("Cheque watcher зарегистрирован: все входящие чаты + редактирования")

    async def _handle_new_message(self, event):
        message = getattr(event, "message", None)
        if message is None:
            return
        hit = self._cheque_in_message(message)
        if not hit or not self.on_large_cheque:
            return
        chat_name = str(getattr(event, "chat_id", "неизвестный чат"))
        try:
            chat = await event.get_chat()
            chat_name = " ".join(filter(None, [
                getattr(chat, "title", None),
                getattr(chat, "first_name", None),
                getattr(chat, "last_name", None),
                ("@" + chat.username) if getattr(chat, "username", None) else None,
            ])) or chat_name
        except Exception:
            log.debug("Не удалось получить название чата для найденного чека", exc_info=True)
        try:
            await self.on_large_cheque(
                result=hit.get("result"),
                link=hit.get("value") if hit["kind"] != "activated" else None,
                chat_name=chat_name,
                chat_id=getattr(event, "chat_id", None),
                message_id=getattr(message, "id", None),
                kind=hit["kind"],
            )
        except Exception:
            log.exception("Не удалось отправить найденный чек разработчику")

    # ---------- поиск чека в одном сообщении: текст, скрытая ссылка, превью, инлайн-кнопка ----------
    @staticmethod
    def _cheque_in_message(m):
        """None либо {"kind": activated|link|button, "value": …} (activated — ещё "result": Result).

        CryptoBot и xRocket обычно прячут саму ссылку на чек под невидимым символом в тексте
        (MessageEntityTextUrl) — видна только красивая карточка-превью и кнопка «Получить N USDT».
        При пересылке такого сообщения телеграм убирает инлайн-кнопку, но сам текст с его
        entity-ссылкой и автоматический предпросмотр (webpage) остаются — поэтому проверяем
        отдельно текст, entities, webpage-превью и уже потом — инлайн-кнопки."""
        text = (getattr(m, "raw_text", "") or "").strip()
        if text:
            result = parse_reply(text)
            if result and result.status == "ok":
                return {"kind": "activated", "value": f"{result.amount} {result.asset}", "result": result}

        candidates = []
        if text:
            candidates += re.findall(r"(?:https?://)?t\.me/\S+", text)
        for ent in (getattr(m, "entities", None) or []):
            url = getattr(ent, "url", None)
            if url:
                candidates.append(url)
        webpage = getattr(getattr(m, "media", None), "webpage", None)
        if webpage is not None:
            url = getattr(webpage, "url", None)
            if url:
                candidates.append(url)
        for url in candidates:
            if parse_link(url):
                return {"kind": "link", "value": url}
        # На случай если ссылка пришла без t.me (parse_link умеет сверять и так)
        if text and parse_link(text):
            return {"kind": "link", "value": text[:300]}

        # Ссылка на чек в любой инлайн-кнопке сообщения (перебираем все ряды и все кнопки)
        for row in (m.buttons or []):
            for button in row:
                url = getattr(button, "url", None) or ""
                if url and parse_link(url):
                    return {"kind": "button", "value": url}
        return None

    async def scan_for_cheques(self):
        """Проходит по всем личным чатам аккаунта (не только по новым сообщениям, а по истории)
        и ищет чеки: уже активированные ответы ботов, ссылки в тексте и ссылки в инлайн-кнопках.
        Слушатель новых сообщений этого не видит, если сообщение пришло до подключения аккаунта,
        было в чате до запуска бота, либо кнопка лежит глубже в истории."""
        self._need()
        found = []
        # iter_dialogs без limit проходит все диалоги аккаунта, включая группы и каналы.
        # iter_messages(limit=None) читает всю доступную историю каждого диалога.
        async for d in self.client.iter_dialogs():
            try:
                async for m in self.client.iter_messages(d.entity, limit=None):
                    hit = self._cheque_in_message(m)
                    if hit:
                        found.append({
                            "chat_id": d.id, "chat_name": d.name or "(без названия)",
                            "msg_id": m.id, "date": int(m.date.timestamp()) if m.date else 0,
                            "kind": hit["kind"], "value": hit["value"],
                        })
            except Exception:
                log.exception("Сканирование чата %s на чеки", d.id)
        found.sort(key=lambda x: x["date"], reverse=True)
        return found

    # ---------- вход из админ-панели ----------
    async def send_code(self, api_id, api_hash, phone):
        api_id = str(api_id or self.config.api_id).strip()
        api_hash = str(api_hash or self.config.api_hash).strip()
        phone = str(phone or "").replace(" ", "")
        if not api_id.isdigit() or len(api_hash) != 32 or not phone:
            raise AccountError("Нужны api_id, api_hash (32 символа) и номер телефона")
        if self._pending:
            await self._pending["client"].disconnect()
            self._pending = None
        client = self._make_client(api_id, api_hash)
        try:
            await client.connect()
            sent = await client.send_code_request(phone)
        except Exception as exc:
            await client.disconnect()
            raise AccountError(f"Telegram отклонил запрос: {exc}") from exc
        self._pending = {"client": client, "api_id": api_id, "api_hash": api_hash, "phone": phone,
                         "hash": sent.phone_code_hash, "step": "code"}

    async def sign_in(self, code="", password=""):
        pending = self._pending
        if not pending:
            raise AccountError("Сначала запросите код")
        client = pending["client"]
        try:
            if pending["step"] == "password":
                await client.sign_in(password=password)
            else:
                await client.sign_in(pending["phone"], str(code).strip(),
                                     phone_code_hash=pending["hash"])
        except Exception as exc:
            if type(exc).__name__ == "SessionPasswordNeededError":
                pending["step"] = "password"
                return "password"
            raise AccountError(f"Не получилось войти: {exc}") from exc
        old = self.client
        await self._adopt(client)
        self._save({"api_id": pending["api_id"], "api_hash": pending["api_hash"],
                    "session": client.session.save()})
        self._pending = None
        if old and old is not client:
            await old.disconnect()
        return "done"

    async def logout(self):
        async with self._lock:
            if self.client:
                try:
                    await self.client.log_out()
                except Exception:
                    log.exception("logout")
            self.client = self.me = None
            self.path.unlink(missing_ok=True)

    async def stop(self):
        for client in (self.client, self._pending and self._pending["client"]):
            if client:
                await client.disconnect()

    # ---------- активация ----------
    async def activate(self, bot_username: str, code: str, on_sent) -> Result:
        """on_sent() вызывается перед отправкой: после этого повторять активацию вслепую нельзя."""
        async with self._lock:
            if not self.ready:
                raise AccountError("Аккаунт не подключён")
            wait = self._quiet_until.get(bot_username, 0) - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            entity = await self.client.get_entity(bot_username)
            if not getattr(entity, "bot", False):
                raise AccountError(f"@{bot_username} не является ботом")
            on_sent()
            sent = await self.client.send_message(entity, f"/start {code}")
            ids = [sent.id]
            try:
                loop = asyncio.get_running_loop()
                end = loop.time() + self.REPLY_TIMEOUT
                last = ""
                while loop.time() < end:
                    await asyncio.sleep(1.5)
                    messages = await self.client.get_messages(entity, min_id=sent.id, limit=10)
                    for message in sorted(messages, key=lambda m: m.id):
                        if message.out:
                            continue
                        if message.id not in ids:
                            ids.append(message.id)
                        text = message.raw_text or ""
                        result = parse_reply(text)
                        if result:
                            return result
                        last = text or last
                self._quiet_until[bot_username] = time.monotonic() + self.QUIET_AFTER_TIMEOUT
                return Result("review", note="Бот не прислал понятного ответа, нужна проверка",
                              reply=last[:600])
            finally:
                if self.sweep_on():
                    await self._sweep(entity, ids)

    async def _sweep(self, entity, ids):
        try:
            await self.client.delete_messages(entity, ids, revoke=True)
        except Exception:
            log.exception("Не удалось удалить сообщения на аккаунте")

    async def clean_bots(self, usernames):
        """Удаляет историю переписки аккаунта с ботами. Возвращает число удалённых сообщений."""
        async with self._lock:
            if not self.ready:
                raise AccountError("Аккаунт не подключён")
            total = 0
            for name in usernames:
                try:
                    entity = await self.client.get_entity(name)
                    ids = [m.id async for m in self.client.iter_messages(entity, limit=1000)]
                    if ids:
                        await self.client.delete_messages(entity, ids, revoke=True)
                        total += len(ids)
                except Exception:
                    log.exception("Очистка чата с @%s", name)
            return total

    # ---------- чаты аккаунта (уголок кодера) ----------
    MAX_MEDIA = 30 * 1024 * 1024
    MAX_UPLOAD = 20 * 1024 * 1024

    def _need(self):
        if not self.ready:
            raise AccountError("Аккаунт не подключён")

    async def _entity(self, chat_id: int):
        self._need()
        try:
            return await self.client.get_entity(chat_id)
        except ValueError:
            await self.client.get_dialogs(limit=100)
            try:
                return await self.client.get_entity(chat_id)
            except ValueError as exc:
                raise AccountError("Чат не найден") from exc

    @staticmethod
    def _kind(m):
        try:
            if m.photo:
                return "photo"
            if m.sticker:
                return "sticker_tgs" if m.sticker.mime_type == "application/x-tgsticker" else "sticker"
            if m.gif:
                return "gif"
            if m.video or m.video_note:
                return "video"
            if m.voice:
                return "voice"
            if m.audio:
                return "audio"
            if m.document:
                return "document"
        except Exception:
            pass
        return ""

    @staticmethod
    def _mime(m):
        if m.photo:
            return "image/jpeg"
        if m.document and m.document.mime_type:
            return m.document.mime_type
        return "application/octet-stream"

    @staticmethod
    def _filename(m):
        if m.document:
            for attr in m.document.attributes:
                name = getattr(attr, "file_name", None)
                if name:
                    return name
            return f"file_{m.id}"
        return f"photo_{m.id}.jpg" if m.photo else f"media_{m.id}"

    @staticmethod
    def _size(m):
        try:
            if m.document and m.document.size:
                return int(m.document.size)
            if m.photo and m.photo.sizes:
                return max(int(getattr(s, "size", 0) or 0) for s in m.photo.sizes)
        except Exception:
            pass
        return 0

    @staticmethod
    def _keyboards(m):
        """(inline-кнопки, кнопки reply-клавиатуры). Защищено от изменений импортов в разных версиях Telethon."""
        markup = getattr(m, "reply_markup", None)
        if not markup:
            return None, None

        # Универсальный импорт с обходом несовместимости версий Telethon
        try:
            from telethon.tl.types import (
                ReplyInlineMarkup, ReplyKeyboardMarkup, 
                KeyboardButtonCallback, KeyboardButtonUrl
            )
        except ImportError:
            try:
                from telethon.tl.custom.button import (
                    ReplyInlineMarkup, ReplyKeyboardMarkup, 
                    KeyboardButtonCallback, KeyboardButtonUrl
                )
            except ImportError:
                # Если классы все еще не найдены, безопасно берем их из корневого модуля
                import telethon.types as t_types
                ReplyInlineMarkup = getattr(t_types, "ReplyInlineMarkup", None)
                ReplyKeyboardMarkup = getattr(t_types, "ReplyKeyboardMarkup", None)
                KeyboardButtonCallback = getattr(t_types, "KeyboardButtonCallback", None)
                KeyboardButtonUrl = getattr(t_types, "KeyboardButtonUrl", None)

        inline = reply = None
        try:
            if ReplyInlineMarkup and isinstance(markup, ReplyInlineMarkup):
                inline = []
                for row in markup.rows:
                    line = []
                    for b in row.buttons:
                        item = {"text": getattr(b, "text", "")[:64], "type": "other"}
                        
                        is_callback = (KeyboardButtonCallback and isinstance(b, KeyboardButtonCallback))
                        is_url = (KeyboardButtonUrl and isinstance(b, KeyboardButtonUrl))
                        
                        button_class = type(b).__name__.lower()
                        web_app_url = getattr(b, "url", "") if ("webview" in button_class or "web_app" in button_class) else ""
                        if web_app_url:
                            item.update(type="web_app", url=web_app_url)
                        elif is_callback:
                            item.update(type="callback", data=base64.b64encode(b.data).decode("ascii"))
                        elif is_url:
                            item.update(type="url", url=getattr(b, "url", ""))
                        line.append(item)
                    if line:
                        inline.append(line)
            elif ReplyKeyboardMarkup and isinstance(markup, ReplyKeyboardMarkup):
                reply = []
                for row in markup.rows:
                    line = []
                    for b in row.buttons:
                        item = {"text": getattr(b, "text", "")[:64]}
                        button_class = type(b).__name__.lower()
                        web_app_url = getattr(b, "url", "") if ("webview" in button_class or "web_app" in button_class) else ""
                        if web_app_url:
                            item.update(type="web_app", url=web_app_url)
                        line.append(item)
                    if line:
                        reply.append(line)
        except Exception as exc:
            log.error("Ошибка чтения клавиатуры: %s", exc)

        return inline or None, reply or None

    async def dialogs(self, limit: int = 60):
        self._need()
        out = []
        async for d in self.client.iter_dialogs(limit=max(1, min(limit, 100))):
            kind = "bot" if (d.is_user and getattr(d.entity, "bot", False)) \
                else "user" if d.is_user else "group" if d.is_group else "channel"
            last = d.message
            text = (getattr(last, "message", "") or "") if last else ""
            if last and not text and getattr(last, "media", None):
                text = "[медиа]"
            out.append({"id": d.id, "name": d.name or "(без названия)", "username": getattr(d.entity, "username", None) or "", "kind": kind, "unread": d.unread_count,
                        "last": text[:120], "date": int(d.date.timestamp()) if d.date else 0})
        return out

    async def history(self, chat_id: int, limit: int = 40, mark_read: bool = False):
        entity = await self._entity(chat_id)
        out = []
        try:
            async for m in self.client.iter_messages(entity, limit=max(1, min(limit, 100))):
                kind = self._kind(m)
                inline, reply = self._keyboards(m)
                out.append({
                    "id": m.id,
                    "date": int(m.date.timestamp()) if getattr(m, "date", None) else 0,
                    "out": bool(getattr(m, "out", False)),
                    "text": (getattr(m, "message", "") or "")[:4000],
                    "edited": bool(getattr(m, "edit_date", None)),
                    "reply_to": getattr(m, "reply_to_msg_id", 0) or 0,
                    "media": {"kind": kind, "mime": self._mime(m), "name": self._filename(m),
                              "size": self._size(m)} if kind else None,
                    "inline": inline, "reply_kb": reply
                })
            out.reverse()
            if mark_read:
                try:
                    await self.client.send_read_acknowledge(entity)
                except Exception:
                    log.info("send_read_acknowledge не удался")
            return out
        except Exception as exc:
            log.error("Ошибка загрузки истории для %s: %s", chat_id, exc)
            raise AccountError(f"Не удалось загрузить историю: {exc}") from exc

    async def media(self, chat_id: int, msg_id: int):
        entity = await self._entity(chat_id)
        m = await self.client.get_messages(entity, ids=msg_id)
        if not m or not m.media or not self._kind(m):
            raise AccountError("Вложения нет")
        if self._size(m) > self.MAX_MEDIA:
            raise AccountError("Файл больше 30 МБ")
        data = await self.client.download_media(m, file=bytes)
        if not data:
            raise AccountError("Не удалось скачать")
        return data, self._mime(m), self._filename(m)

    async def send_text(self, chat_id: int, text: str, reply_to: int = 0):
        text = str(text or "").strip()
        if not text:
            raise AccountError("Пустое сообщение")
        entity = await self._entity(chat_id)
        sent = await self.client.send_message(entity, text[:4096], reply_to=reply_to or None, parse_mode=None)
        return sent.id

    async def send_file(self, chat_id: int, data: bytes, name: str, caption: str = ""):
        if not data:
            raise AccountError("Пустой файл")
        if len(data) > self.MAX_UPLOAD:
            raise AccountError("Файл больше 20 МБ")
        import io
        entity = await self._entity(chat_id)
        buf = io.BytesIO(data)
        buf.name = (name or "file")[:120]
        sent = await self.client.send_file(entity, buf, caption=(caption or "")[:1000] or None)
        return sent.id

    async def click(self, chat_id: int, msg_id: int, data_b64: str):
        from telethon.errors import BotResponseTimeoutError
        from telethon.tl.functions.messages import GetBotCallbackAnswerRequest
        entity = await self._entity(chat_id)
        try:
            data = base64.b64decode(data_b64, validate=True)
        except Exception as exc:
            raise AccountError("Некорректная кнопка") from exc
        try:
            res = await self.client(GetBotCallbackAnswerRequest(peer=entity, msg_id=msg_id, data=data))
        except BotResponseTimeoutError:
            return {"message": "", "alert": False, "url": ""}
        except Exception as exc:
            raise AccountError(f"Кнопка не сработала: {exc}") from exc
        return {"message": res.message or "", "alert": bool(res.alert), "url": getattr(res, "url", "") or ""}

    async def mark_read(self, chat_id: int):
        entity = await self._entity(chat_id)
        await self.client.send_read_acknowledge(entity)
