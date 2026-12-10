"""Отдельный бот для заявок: присылает «#номер / телефон / банк / остаток», обновляет остаток
после каждой выплаты и удаляет сообщение, когда заявка завершена или отменена. Токен и получатели задаются в уголке кодера.
Подключается из main.py и не меняет остальную логику: слушает уведомления Core."""
import asyncio
import logging
import re
import time
from contextlib import suppress

from . import money
from .core import Core
from .errors import Err
from .telegram import BotAPI, TelegramError

log = logging.getLogger("forward")
EVENTS = ("order_new", "order_done", "order_cancelled", "payment_sent", "payment_void", "dispute_resolved")
REFRESH = ("payment_sent", "payment_void", "dispute_resolved")  # меняют остаток; первым аргументом идёт id выплаты
FINISH_WORD = {"order_done": "завершена", "order_cancelled": "отменена"}
TOKEN_RE = re.compile(r"\d{6,12}:[A-Za-z0-9_-]{30,50}")
MAX_IDS = 20
MAX_BODY = 4096


def parse_ids(raw) -> list[int]:
    ids = []
    for part in re.split(r"[\s,;]+", str(raw or "").strip()):
        if not part:
            continue
        if not re.fullmatch(r"-?\d{1,15}", part) or int(part) == 0:
            raise Err(f"Некорректный ID: {part[:20]}. Нужны только цифры")
        if int(part) not in ids:
            ids.append(int(part))
    if len(ids) > MAX_IDS:
        raise Err(f"Не больше {MAX_IDS} получателей")
    return ids


class Forwarder:
    def __init__(self, core):
        self.core = core
        self.db = core.db
        self.tasks = set()
        self.db.run("CREATE TABLE IF NOT EXISTS fwd_config(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        self.db.run("CREATE TABLE IF NOT EXISTS fwd_msgs(order_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, "
                    "message_id INTEGER NOT NULL, PRIMARY KEY(order_id, chat_id))")

    # ---------- настройки ----------
    def cfg(self) -> dict:
        raw = {r["key"]: r["value"] for r in self.db.all("SELECT key,value FROM fwd_config")}
        return {"token": raw.get("token", ""), "bot": raw.get("bot", ""), "on": raw.get("on", "1") == "1",
                "ids": [int(x) for x in raw.get("ids", "").split(",") if x]}

    def put(self, **values):
        for key, value in values.items():
            self.db.run("INSERT OR REPLACE INTO fwd_config(key,value) VALUES(?,?)", key, str(value))

    def public(self) -> dict:
        """Состояние для экрана. Сам токен наружу не отдаётся."""
        cfg = self.cfg()
        hint = cfg["token"].split(":")[0] + ":••••" if cfg["token"] else ""
        return {"configured": bool(cfg["token"]), "on": cfg["on"], "bot": cfg["bot"],
                "token_hint": hint, "ids": cfg["ids"]}

    async def save(self, actor, body: dict):
        cur = self.cfg()
        token = str(body.get("token") or "").strip()
        ids = parse_ids(body.get("ids"))
        on = bool(body.get("on", True))
        if on and not ids:
            raise Err("Укажите хотя бы одного получателя")
        if token:
            if not TOKEN_RE.fullmatch(token):
                raise Err("Токен выглядит неверно, он должен быть вида 123456:ABC…")
            if token == self.core.config.bot_token:
                raise Err("Это токен основного бота. Нужен отдельный бот из @BotFather")
            try:
                me = await BotAPI(token).call("getMe")
            except TelegramError:
                raise Err("Telegram не принял этот токен") from None
            self.put(token=token, bot=me.get("username", ""))
        elif not cur["token"]:
            raise Err("Вставьте токен бота")
        self.put(ids=",".join(map(str, ids)), on="1" if on else "0")
        self.core.dev_log(actor, "fwd", f"бот заявок: получателей {len(ids)}, {'включён' if on else 'выключен'}")

    def clear(self, actor):
        self.db.run("DELETE FROM fwd_config")
        self.core.dev_log(actor, "fwd", "бот заявок: настройки удалены")

    async def test(self) -> dict:
        cfg = self.cfg()
        if not cfg["token"] or not cfg["ids"]:
            raise Err("Сначала сохраните токен и получателей")
        api, results = BotAPI(cfg["token"]), []
        for cid in cfg["ids"]:
            try:
                await api.call("sendMessage", chat_id=cid, text="Тест: бот заявок подключён")
                results.append({"id": cid, "ok": True})
            except TelegramError as exc:
                results.append({"id": cid, "ok": False, "error": exc.description[:120]})
        return {"results": results}

    # ---------- события заявок ----------
    def spawn(self, event, *args):
        task = asyncio.get_running_loop().create_task(self._run(event, *args))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def _run(self, event, first, *_):
        try:
            cfg = self.cfg()
            if not cfg["token"]:
                return
            api = BotAPI(cfg["token"])
            if event == "order_new":
                if cfg["on"]:
                    await self._send(api, cfg["ids"], first)
            elif event in REFRESH:
                payment = self.core.payment(first)
                if payment:
                    await self._refresh(api, payment["order_id"])
            else:
                await self._finish(api, first, FINISH_WORD[event])
        except Exception:
            log.exception("Бот заявок: ошибка обработки %s", event)

    def _text(self, order) -> str:
        left = money.fmt(self.core.left(order))
        return f"#{order['id']}\n{order['phone']}\n{order['bank']}\n{left} {order['currency']}"

    async def _refresh(self, api, order_id):
        """После выплаты, отмены выплаты или решённого спора обновляем остаток в уже отправленных сообщениях."""
        order = self.core.order(order_id)
        if not order:
            return
        text = self._text(order)
        for row in self.db.all("SELECT chat_id,message_id FROM fwd_msgs WHERE order_id=?", order_id):
            with suppress(TelegramError):  # «сообщение не изменилось» и удалённые вручную сообщения не ошибка
                await api.call("editMessageText", chat_id=row["chat_id"], message_id=row["message_id"], text=text)

    async def _send(self, api, ids, order_id):
        order = self.core.order(order_id)
        if not order:
            return
        text = self._text(order)
        for cid in ids:
            if self.db.one("SELECT 1 FROM fwd_msgs WHERE order_id=? AND chat_id=?", order_id, cid):
                continue  # заявка вернулась в очередь: второй раз не дублируем
            try:
                msg = await api.call("sendMessage", chat_id=cid, text=text)
            except TelegramError as exc:
                log.warning("Бот заявок: не удалось отправить #%s получателю %s: %s", order_id, cid, exc.description)
                continue
            self.db.run("INSERT OR REPLACE INTO fwd_msgs(order_id,chat_id,message_id) VALUES(?,?,?)",
                        order_id, cid, msg["message_id"])

    async def _finish(self, api, order_id, word):
        for row in self.db.all("SELECT chat_id,message_id FROM fwd_msgs WHERE order_id=?", order_id):
            try:
                await api.call("deleteMessage", chat_id=row["chat_id"], message_id=row["message_id"])
            except TelegramError:
                # Telegram не даёт боту удалять сообщения старше 48 часов: тогда хотя бы помечаем.
                with suppress(TelegramError):
                    await api.call("editMessageText", chat_id=row["chat_id"], message_id=row["message_id"],
                                   text=f"#{order_id} {word}")
        self.db.run("DELETE FROM fwd_msgs WHERE order_id=?", order_id)


def install(core):
    """Вызывается из main.py после создания Core."""
    core.forwarder = Forwarder(core)


_notify = Core.notify


async def _notify_and_forward(self, event, *args):
    await _notify(self, event, *args)
    fwd = getattr(self, "forwarder", None)
    if fwd and event in EVENTS:
        fwd.spawn(event, *args)


Core.notify = _notify_and_forward


def mount(app, core):
    """Добавляет в веб-приложение четыре адреса /api/fwd.* только для разработчика."""
    import json

    from starlette.responses import JSONResponse
    from starlette.routing import Route

    from .web import HEADERS, check_init_data

    fwd = core.forwarder

    def reply(data, status=200):
        return JSONResponse(data, status, headers={"Cache-Control": "no-store", **HEADERS})

    def developer(request):
        user = check_init_data(request.headers.get("x-init-data", ""), core.config.bot_token, time.time())
        if not user:
            raise Err("Откройте приложение из Telegram заново")
        core.require_developer(user["id"])
        return user["id"]

    async def body_of(request):
        raw = b""
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > MAX_BODY:
                raise Err("Слишком большой запрос")
        data = json.loads(raw or b"{}")
        if not isinstance(data, dict):
            raise ValueError
        return data

    def route(handler):
        async def run(request):
            try:
                return reply(await handler(request, developer(request)))
            except Err as exc:
                return reply({"error": str(exc)}, 400)
            except (ValueError, KeyError, TypeError):
                return reply({"error": "Некорректный запрос"}, 400)
            except Exception:
                log.exception("fwd api")
                return reply({"error": "Внутренняя ошибка, попробуйте ещё раз"}, 500)
        return run

    async def state(request, uid):
        return fwd.public()

    async def save(request, uid):
        await fwd.save(uid, await body_of(request))
        return fwd.public()

    async def test(request, uid):
        return await fwd.test()

    async def clear(request, uid):
        fwd.clear(uid)
        return fwd.public()

    app.router.routes[0:0] = [
        Route("/api/fwd.state", route(state), methods=["GET"]),
        Route("/api/fwd.save", route(save), methods=["POST"]),
        Route("/api/fwd.test", route(test), methods=["POST"]),
        Route("/api/fwd.clear", route(clear), methods=["POST"]),
    ]
