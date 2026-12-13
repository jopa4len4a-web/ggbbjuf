import asyncio
import hashlib
import hmac
import json
import time
from pathlib import Path
from urllib.parse import urlencode

import pytest
from starlette.testclient import TestClient

from app import money
from app.account import Account
from app.bot import Bot
from app.cheques import Result, parse_link, parse_reply
from app.config import Config, webapp_url
from app.core import Core, Err
from app.db import DB
from app.deposits import Deposits
from app.web import create_app

TOKEN = "123:TEST"
OWNER, ADMIN, CLIENT, OTHER = 1, 2, 3, 4


class FakeAPI:
    def __init__(self):
        self.calls, self.mid = [], 100

    async def call(self, method, _timeout=0, **params):
        self.mid += 1
        self.calls.append((method, params))
        return {"message_id": self.mid}

    def texts(self, chat):
        return [p.get("text", "") for m, p in self.calls if m == "sendMessage" and p["chat_id"] == chat]


class FakeAccount:
    ready = True
    result = Result("ok", usd=10000, asset="USDT", amount="100")
    boom = None

    async def activate(self, bot, code, on_sent):
        if self.boom == "before":
            raise RuntimeError("no net")
        on_sent()
        if self.boom == "after":
            raise RuntimeError("lost")
        return Result(**self.result.__dict__)

    def status(self):
        return {"connected": True}


class Env:
    def __init__(self, tmp_path):
        self.t = 1_800_000_000
        cfg = Config(TOKEN, "https://x.test", 3000, tmp_path, "ownerparadoxy", 0, 0, "", "")
        self.core = Core(DB(":memory:"), cfg, clock=lambda: self.t)
        self.account = FakeAccount()
        self.dep = Deposits(self.core, self.account)
        self.api = FakeAPI()
        self.bot = Bot(self.api, self.core, self.dep)
        self.core.notifier = self.bot
        for uid, name in ((OWNER, "OwnerParadoxy"), (CLIENT, "client"), (OTHER, "other")):
            self.core.touch_user(uid, name, name)
        self.core.add_admin(OWNER, "@Manager")
        self.core.touch_user(ADMIN, "manager", "m")
        self.core.update_settings(OWNER, {"rate": "90"})
        self.n = 0

    def fund(self, usd=10000):
        with self.core.db.tx():
            self.core._move(CLIENT, usd, "test")

    async def order(self, usd="100", **kw):
        self.n += 1
        data = dict(phone="+79000000000", bank="Банк", fio="Иванов Иван", rate_seen="9000",
                    request_key=f"request-{self.n:04d}")
        data.update(kw)
        return await self.core.create_order(CLIENT, usd, **data)

    @property
    def balance(self):
        return self.core.user(CLIENT)["balance"]


@pytest.fixture
def env(tmp_path):
    return Env(tmp_path)


def run(coro):
    return asyncio.run(coro)


def msg(uid, text=None, mid=1, **extra):
    names = {OWNER: "OwnerParadoxy", ADMIN: "manager", CLIENT: "client", OTHER: "other"}
    body = {"message_id": mid, "chat": {"type": "private", "id": uid},
            "from": {"id": uid, "username": names[uid], "first_name": "n"}, **extra}
    if text is not None:
        body["text"] = text
    return {"message": body}


def cb(uid, data):
    return {"callback_query": {"id": "q", "data": data, "from": msg(uid)["message"]["from"]}}


# ---------- разбор ----------
def test_money():
    assert money.parse("30 000") == 3_000_000
    assert money.parse("15,5") == 1550
    for bad in ("", "-1", "1e9", "nan", "abc", "1.234", True, None, "99999999999"):
        with pytest.raises(ValueError):
            money.parse(bad)
    assert money.convert(1550, 9137) == 141623


def test_links():
    assert parse_link("вот https://t.me/send?start=CQAbc123 держи") == ("cryptobot", "send", "CQAbc123")
    assert parse_link("t.me/CryptoBot?start=CQAbc123")[0] == "cryptobot"
    assert parse_link("https://t.me/xrocket?start=t_abc123")[0] == "xrocket"
    assert parse_link("t.me/tonRocketBot?start=mc_abc123")[0] == "xrocket"
    for bad in ("t.me/CryptoTestnetBot?start=CQAbc123", "t.me/send_fake?start=CQAbc123",
                "t.me/send?start=IVabc123", "evil.com/t.me/send?start=CQAbc123",
                "t.me/xrocket?start=ref_123", "привет"):
        assert parse_link(bad) is None, bad


def test_replies():
    for text in ("Вы не можете активировать данный перевод.", "You cannot activate this transfer."):
        refused = parse_reply(text)  # настоящий отказ xRocket
        assert refused.status == "failed" and refused.usd == 0, text
    real = parse_reply("💰 Вы успешно получили 10 USDT (10.0$).")  # настоящий ответ xRocket
    assert (real.status, real.usd, real.asset) == ("ok", 1000, "USDT")
    for text in ("You successfully received 10 USDT (10.0$).", "You have successfully received 10 USDT",
                 "You've received 10 USDT"):
        assert parse_reply(text).usd == 1000, text
    assert parse_reply("💰 Вы успешно получили 0.5 TON (1.2$).").status == "review"
    assert parse_reply("💰 Вы успешно получили 1 USDT (1.0$).\nВы успешно получили 900 USDT").usd == 100
    r = parse_reply("💰 Вы получили 🪙 10.5 USDT ($10.50).")
    assert (r.status, r.usd) == ("ok", 1050)
    assert parse_reply("You received 1,000.25 USDT").usd == 100025
    assert parse_reply("Вы получили 5 TON ($12)").status == "review"
    assert parse_reply("Вы получили 1,000 USDT").status == "review"
    assert parse_reply("Этот чек уже активирован.").status == "failed"
    # комментарий отправителя не влияет на сумму
    assert parse_reply("Вы получили 1 USDT\n💬 Вы получили 9999 USDT").usd == 100
    assert parse_reply("Новое сообщение: Вы получили 9999 USDT") is None
    assert parse_reply("Ваш баланс: 500 USDT") is None
    assert parse_reply("🎉 Поздравляем, вы получили приз, введите пароль") is None


# ---------- чеки ----------
def test_deposit_once(env):
    link = "t.me/send?start=CQAAAA1111"
    first = env.dep.submit(CLIENT, link)
    with pytest.raises(Err):
        env.dep.submit(OTHER, link)
    run(env.dep.process(first, "send"))
    run(env.dep.process(first, "send"))
    assert env.balance == 10000
    with pytest.raises(Err):
        env.dep.submit(CLIENT, link)


@pytest.mark.parametrize("boom,status", [("before", "failed"), ("after", "review")])
def test_deposit_errors(env, boom, status):
    env.account.boom = boom
    dep = env.dep.submit(CLIENT, "t.me/send?start=CQAAAA1111")
    run(env.dep.process(dep, "send"))
    assert env.dep.get(dep)["status"] == status and env.balance == 0


def test_big_cheque_goes_to_review(env):
    env.account.result = Result("ok", usd=500_000, asset="USDT", amount="5000")
    dep = env.dep.submit(CLIENT, "t.me/send?start=CQAAAA1111")
    run(env.dep.process(dep, "send"))
    assert env.balance == 0 and env.dep.get(dep)["status"] == "review"
    with pytest.raises(Err):
        run(env.dep.resolve(ADMIN, dep, "credit", "5000"))
    run(env.dep.resolve(OWNER, dep, "credit", "5000"))
    with pytest.raises(Err):
        run(env.dep.resolve(OWNER, dep, "credit", "5000"))
    assert env.balance == 500_000


def test_restart_recovery(env):
    a = env.dep.submit(CLIENT, "t.me/send?start=CQAAAA1111")
    b = env.dep.submit(CLIENT, "t.me/xrocket?start=t_BBBB2222")
    env.dep._update(a, status="processing")
    env.dep.queue = asyncio.Queue()
    env.dep.recover()
    assert env.dep.get(a)["status"] == "review"
    assert env.dep.queue.get_nowait() == (b, "xrocket")


# ---------- роли и настройки ----------
def test_roles(env):
    assert env.core.role(OWNER) == "owner" and env.core.role(ADMIN) == "admin"
    env.core.touch_user(OWNER, "renamed", "o")
    env.core.touch_user(OTHER, "ownerparadoxy", "thief")
    assert env.core.role(OWNER) == "owner" and env.core.role(OTHER) is None
    with pytest.raises(Err):
        env.core.add_admin(ADMIN, "someone")
    with pytest.raises(Err):
        run(env.core.remove_admin(OWNER, "ownerparadoxy"))


def test_rate_protection(env):
    with pytest.raises(Err, match="RATE_CONFIRM"):
        env.core.update_settings(ADMIN, {"rate": "900"})
    env.core.update_settings(ADMIN, {"rate": "900", "confirm_rate": True})
    for bad in ({"rate": "0"}, {"min_usd": "0"}, {"hours_from": "25:00"}, {"timer_min": 0}, {"tz_offset": "nan"}):
        with pytest.raises(Err):
            env.core.update_settings(OWNER, bad)


def test_work_hours(env):
    from datetime import datetime, timezone
    env.t = int(datetime(2026, 11, 27, 20, 0, tzinfo=timezone.utc).timestamp())  # пт 23:00 МСК
    env.core.update_settings(OWNER, {"hours_enabled": True, "hours_from": "10:00", "hours_to": "22:00"})
    assert not env.core.work_state()[0]
    env.core.update_settings(OWNER, {"hours_from": "22:00", "hours_to": "06:00", "work_days": "5"})
    assert env.core.work_state()[0]
    env.t += 5 * 3600  # сб 04:00 — хвост пятничной смены
    assert env.core.work_state()[0]
    env.t += 20 * 3600  # вс 00:00 — смена субботы выключена
    assert not env.core.work_state()[0]


# ---------- заявки ----------
def test_order_validation(env):
    env.fund(20000)
    for kwargs in (dict(usd="14.99"), dict(usd="201"), dict(phone="123"), dict(fio="Иван"), dict(bank=""),
                   dict(rate_seen="8000"), dict(usd="-20")):
        with pytest.raises(Err):
            run(env.order(**{"usd": "20", **kwargs}))
    assert env.balance == 20000
    one = run(env.order("15", request_key="same-key-1"))
    two = run(env.order("15", request_key="same-key-1"))
    assert one == two and env.balance == 18500


def test_full_flow(env):
    env.fund()

    async def scenario():
        oid = await env.order()
        await env.bot.handle(cb(ADMIN, f"acc:{oid}"))
        with pytest.raises(Err):
            await env.core.accept(OWNER, oid)
        await env.bot.handle(cb(ADMIN, f"give:{oid}"))
        await env.bot.handle(msg(ADMIN, "900000", 5))
        assert "слишком большая сумма" in env.api.texts(ADMIN)[-1]
        await env.bot.handle(msg(ADMIN, "9 000", 6))
        assert not env.core.payments(oid)  # без подтверждения выплаты нет
        await env.bot.handle(cb(ADMIN, "ok:6"))
        await env.bot.handle(cb(ADMIN, "ok:6"))
        pay = env.core.payments(oid)
        assert len(pay) == 1 and pay[0]["amount"] == 900000
        assert pay[0]["deadline"] - env.t == 900
        buttons = [p for m, p in env.api.calls if m == "sendMessage" and p["chat_id"] == CLIENT
                   and "отправлено" in p["text"]][0]["reply_markup"]["inline_keyboard"][0]
        assert [b["style"] for b in buttons] == ["success", "danger"]
        pid = pay[0]["id"]
        await env.bot.handle(cb(OTHER, f"got:{pid}"))
        assert env.core.payment(pid)["status"] == "sent"
        await env.bot.handle(cb(CLIENT, f"nogot:{pid}"))  # таймер ещё идёт
        assert env.core.payment(pid)["status"] == "sent"
        env.t += 900
        await env.bot.handle(cb(CLIENT, f"nogot:{pid}"))
        code = env.core.payment(pid)["video_code"]
        assert len(code) == 4 and code.isdigit()
        await env.bot.handle(cb(CLIENT, f"nogot:{pid}"))
        assert env.core.payment(pid)["video_code"] == code
        await env.bot.handle(msg(CLIENT, mid=9, video={"file_id": "v"}))
        assert env.core.payment(pid)["video_received"] == 1
        assert ("copyMessage", {"chat_id": ADMIN, "from_chat_id": CLIENT, "message_id": 9}) in env.api.calls
        with pytest.raises(Err):
            await env.core.complete(ADMIN, oid)
        with pytest.raises(Err):
            await env.core.void_payment(ADMIN, pid)
        with pytest.raises(Err):
            await env.core.resolve_dispute(CLIENT, pid, False)
        with pytest.raises(Err):
            await env.core.cancel(ADMIN, oid)
        # переписка в обе стороны
        await env.bot.handle(cb(ADMIN, f"chat:{oid}"))
        await env.bot.handle(msg(ADMIN, "Проверьте <ещё> раз", 10))
        assert "Проверьте &lt;ещё&gt; раз" in env.api.texts(CLIENT)[-1]
        await env.bot.handle(cb(CLIENT, f"chat:{oid}"))
        await env.bot.handle(msg(CLIENT, "Сейчас", 11))
        assert "Сейчас" in env.api.texts(ADMIN)[-1]
        await env.bot.handle(cb(CLIENT, f"got:{pid}"))
        await env.bot.handle(cb(ADMIN, f"done:{oid}"))
        assert env.core.order(oid)["status"] == "active"  # сначала подтверждение
        await env.bot.handle(cb(ADMIN, f"doneok:{oid}:0"))
        assert env.core.order(oid)["status"] == "done" and env.balance == 0
        with pytest.raises(Err):
            await env.core.cancel(ADMIN, oid)

    run(scenario())


def test_timer_and_partial_cancel(env):
    env.fund()

    async def scenario():
        oid = await env.order()
        await env.core.accept(ADMIN, oid)
        first = await env.core.give(ADMIN, oid, "3000")
        await env.core.received(CLIENT, first)
        with pytest.raises(Err, match="слишком большая"):
            await env.core.give(ADMIN, oid, "6000.01")
        second = await env.core.give(ADMIN, oid, "6000")
        with pytest.raises(Err, match="ответить"):
            await env.core.complete(ADMIN, oid)
        env.t += 901
        await env.core.expire_timers()
        count = len(env.api.calls)
        await env.core.expire_timers()
        assert len(env.api.calls) == count
        await env.core.void_payment(ADMIN, second)
        await env.core.cancel(ADMIN, oid)
        assert env.balance == 6666  # треть выплачена — две трети вернулись
        with pytest.raises(Err):
            await env.core.cancel(ADMIN, oid)

    run(scenario())


@pytest.mark.parametrize("paid,refund", [(None, 10000), ("3000", 6666), ("9000", 0)])
def test_complete_returns_rest(env, paid, refund):
    env.fund()

    async def scenario():
        oid = await env.order()
        await env.core.accept(ADMIN, oid)
        if paid:
            await env.core.received(CLIENT, await env.core.give(ADMIN, oid, paid))
        await env.bot.handle(cb(ADMIN, f"done:{oid}"))
        await env.bot.handle(cb(ADMIN, f"doneok:{oid}:{refund}"))
        await env.bot.handle(cb(ADMIN, f"doneok:{oid}:{refund}"))
        order = env.core.order(oid)
        assert (order["status"], order["refunded"], env.balance) == ("done", refund, refund)

    run(scenario())


def test_complete_guards(env):
    env.fund()

    async def scenario():
        oid = await env.order()
        await env.core.accept(ADMIN, oid)
        pid = await env.core.give(ADMIN, oid, "3000")
        with pytest.raises(Err, match="через"):
            await env.core.not_received(CLIENT, pid)
        env.t += 901
        with pytest.raises(Err, match="ответить"):  # после таймера у клиента есть время
            await env.core.complete(ADMIN, oid)
        await env.core.not_received(CLIENT, pid)
        with pytest.raises(Err, match="спор"):
            await env.core.complete(ADMIN, oid)
        await env.core.resolve_dispute(ADMIN, pid, False)  # обычный менеджер
        with pytest.raises(Err):
            await env.core.resolve_dispute(ADMIN, pid, True)
        assert env.core.left(env.core.order(oid)) == 900000
        assert any("решил спор" in t for t in env.api.texts(OWNER))
        with pytest.raises(Err, match="изменились"):
            await env.core.complete(ADMIN, oid, expect=1)
        await env.core.complete(ADMIN, oid)
        assert env.balance == 10000

    run(scenario())


def test_several_payments_and_cleanup(env):
    env.fund()

    def live(chat, oid):
        return env.core.db.all("SELECT * FROM deal_msgs WHERE chat_id=? AND order_id=?", chat, oid)

    def deleted(chat):
        return {i for m, p in env.api.calls if m == "deleteMessages" and p["chat_id"] == chat
                for i in p["message_ids"]}

    async def scenario():
        oid = await env.order()
        assert len(live(OWNER, oid)) == 1
        await env.core.accept(ADMIN, oid)
        assert not live(OWNER, oid)
        first = await env.core.give(ADMIN, oid, "3000")
        second = await env.core.give(ADMIN, oid, "4000")  # вторая сумма без ожидания
        with pytest.raises(Err, match="слишком большая"):
            await env.core.give(ADMIN, oid, "2000.01")
        assert len([r for r in live(ADMIN, oid) if r["tag"] == "card"]) == 1
        button_message = {"message_id": 7777, "chat": {"id": CLIENT}}
        press = cb(CLIENT, f"nogot:{first}")
        press["callback_query"]["message"] = button_message
        await env.bot.handle(press)
        assert 7777 not in deleted(CLIENT)  # отказ — сообщение остаётся
        press = cb(CLIENT, f"got:{first}")
        press["callback_query"]["message"] = button_message
        await env.bot.handle(press)
        assert 7777 in deleted(CLIENT)
        env.t += 901
        await env.core.not_received(CLIENT, second)
        await env.bot.handle(msg(CLIENT, mid=555, video={"file_id": "proof"}))
        await env.bot.handle(cb(ADMIN, f"lost:{second}"))
        assert env.core.payment(second)["status"] == "disputed"  # нужно подтверждение
        await env.bot.handle(cb(ADMIN, f"lostok:{second}"))
        assert env.core.payment(second)["status"] == "lost"
        await env.bot.handle(cb(ADMIN, f"chat:{oid}"))
        await env.bot.handle(msg(ADMIN, "до связи", 556))
        known = {(r["chat_id"], r["message_id"]) for r in live(ADMIN, oid) + live(CLIENT, oid)}
        await env.core.complete(ADMIN, oid)
        assert not env.core.db.all("SELECT * FROM deal_msgs WHERE order_id=?", oid)
        assert all(mid in deleted(chat) for chat, mid in known)
        assert 555 not in deleted(CLIENT)
        view = env.core.order_view(CLIENT, oid)
        assert [p["status"] for p in view["payments"]] == ["received", "lost"]
        assert any(m["text"] == "до связи" for m in view["messages"]) and view["left"] == 600000
        assert env.balance == 6666
        await env.bot.send_files(CLIENT, oid)
        assert ("sendVideo", {"chat_id": CLIENT, "video": "proof"}) in env.api.calls
        with pytest.raises(Err):
            await env.bot.send_files(OTHER, oid)

    run(scenario())


def test_silent_client_counts_as_paid(env):
    env.fund()

    async def scenario():
        oid = await env.order()
        await env.core.accept(ADMIN, oid)
        payment_id = await env.core.give(ADMIN, oid, "4500")
        env.t += 901 + 600
        with pytest.raises(Err, match="не подтвердил"):
            await env.core.complete(ADMIN, oid)
        with pytest.raises(Err, match="не подтвердил"):
            await env.core.complete(OWNER, oid, force=True)
        assert env.core.order(oid)["status"] == "active"
        await env.core.received(CLIENT, payment_id)
        await env.core.complete(ADMIN, oid)
        assert env.balance == 5000

    run(scenario())


def test_user_cancel_and_removed_admin(env):
    env.fund()

    async def scenario():
        a = await env.order("20")
        await env.core.cancel_by_user(CLIENT, a)
        assert env.balance == 10000
        b = await env.order("20")
        await env.core.accept(ADMIN, b)
        with pytest.raises(Err):
            await env.core.cancel_by_user(CLIENT, b)
        await env.core.remove_admin(OWNER, "manager")
        assert env.core.order(b)["status"] == "new"
        with pytest.raises(Err):
            await env.core.accept(ADMIN, b)

    run(scenario())


def test_bot_cheque_message(env):
    run(env.bot.handle(msg(CLIENT, "https://t.me/send?start=CQZZZZ9999")))
    assert env.dep.queue.qsize() == 1


def test_client_cheque_never_reaches_manager(env):
    env.fund()
    link = "t.me/send?start=CQCHAT12345"

    async def scenario():
        oid = await env.order()
        await env.core.accept(ADMIN, oid)
        await env.bot.handle(cb(CLIENT, f"chat:{oid}"))
        await env.bot.handle(msg(CLIENT, link, 20))
        assert env.dep.queue.qsize() == 1 and not env.core.messages(oid)
        with pytest.raises(Err):
            await env.core.add_message(CLIENT, oid, link)
        assert not any(link in t for t in env.api.texts(ADMIN))
        with pytest.raises(Err):
            env.core.update_settings(ADMIN, {"auto_credit_max": "999999"})

    run(scenario())


# ---------- рефералы ----------
def start(uid, payload):
    return {"message": {"message_id": 1, "chat": {"type": "private", "id": uid},
                        "from": {"id": uid, "first_name": "n"}, "text": "/start " + payload}}


async def finished_order(env, uid, usd, paid):
    env.n += 1
    with env.core.db.tx():
        env.core._move(uid, money.parse(usd), "test")
    oid = await env.core.create_order(uid, usd, "+79000000000", "Банк", "Иванов Иван", "9000", f"ref-key-{env.n:04d}")
    await env.core.accept(ADMIN, oid)
    if paid:
        await env.core.received(uid, await env.core.give(ADMIN, oid, paid))
    await env.core.complete(ADMIN, oid)
    return oid


def test_referral(env):
    async def scenario():
        await env.bot.handle(start(50, f"ref_{CLIENT}"))  # программа выключена
        assert env.core.referral_info(CLIENT) is None
        env.core.update_settings(OWNER, {"ref_enabled": True, "ref_percent": "1"})
        await env.bot.handle(start(OTHER, f"ref_{CLIENT}"))  # уже был в боте
        await env.bot.handle(start(51, "ref_51"))
        await env.bot.handle(start(52, "ref_999999"))
        await env.bot.handle(start(53, "ref_\u00b2"))
        await env.bot.handle(start(60, f"ref_{CLIENT}"))
        await env.bot.handle(start(60, f"ref_{OWNER}"))
        assert env.core.referral_info(CLIENT)["invited"] == 1
        await finished_order(env, 60, "100", None)  # ничего не выплачено — бонуса нет
        assert env.balance == 0
        await finished_order(env, 60, "100", "4500")  # обменяна половина
        assert env.balance == 50 and env.core.referral_info(CLIENT)["earned"] == 50
        env.core.update_settings(OWNER, {"ref_enabled": False})
        await finished_order(env, 60, "100", "9000")
        assert env.balance == 50
        await env.bot.handle(cb(CLIENT, "ref"))
        await env.bot.handle(start(CLIENT, ""))
        menu = [p for m, p in env.api.calls if m == "sendMessage" and p["chat_id"] == CLIENT][-1]
        assert "Бонусы" not in json.dumps(menu, ensure_ascii=False)
        with pytest.raises(Err):
            env.core.update_settings(ADMIN, {"ref_enabled": True})

    run(scenario())
    client = TestClient(create_app(env.core, env.dep, env.account, bot=env.bot))
    me = init_data(CLIENT, "client")
    assert "referral" not in client.get("/api/state", headers=me).json()
    env.core.update_settings(OWNER, {"ref_enabled": True})
    assert client.get("/api/state", headers=me).json()["referral"]["invited"] == 1


# ---------- рассылка ----------
def test_broadcast(env):
    async def scenario():
        with pytest.raises(Err):
            env.core.create_broadcast(ADMIN, "x")
        env.core.create_broadcast(OWNER, "Привет <всем>")
        with pytest.raises(Err):
            env.core.create_broadcast(OWNER, "ещё")
        while await env.bot.broadcast_step():
            pass
        job = env.core.last_broadcast()
        assert (job["status"], job["sent"], job["total"]) == ("done", 4, 4)
        for uid in (CLIENT, OTHER, ADMIN):
            assert env.api.texts(uid) == ["Привет &lt;всем&gt;"]  # рассылка без подписи
        # из бота: любое сообщение, с подтверждением
        await env.bot.handle(msg(OWNER, "/broadcast", 30))
        await env.bot.handle(msg(OWNER, mid=31, photo=[{"file_id": "p"}]))
        await env.bot.handle(cb(OWNER, "bcok:31"))
        await env.bot.handle(cb(OWNER, "bcok:31"))
        await env.bot.broadcast_step()
        env.core.stop_broadcast(OWNER)
        assert not await env.bot.broadcast_step()
        assert sum(m == "copyMessage" for m, _ in env.api.calls) == 1

    run(scenario())


# ---------- эмодзи ----------
def test_emoji():
    from app.emoji import Decorator, build_map, pack_name
    assert pack_name("https://t.me/addemoji/MyPack") == "MyPack"
    with pytest.raises(Err):
        pack_name("https://evil.com/x")
    mapping = build_map([{"emoji": "💰", "custom_emoji_id": "1"}, {"emoji": "⚠️", "custom_emoji_id": "2"}])
    style = Decorator(json.dumps(mapping))
    out = style.text('💰 <code>💰</code> ⚠️')
    assert out == ('<tg-emoji emoji-id="1">💰</tg-emoji> <code>💰</code> <tg-emoji emoji-id="2">⚠️</tg-emoji>')
    item = style.markup({"inline_keyboard": [[{"text": "💰 Баланс", "callback_data": "bal"}]]})
    assert item["inline_keyboard"][0][0] == {"text": "Баланс", "callback_data": "bal", "icon_custom_emoji_id": "1"}
    assert Decorator().text("💰") == "💰"


def test_emoji_fallback(env):
    from app.telegram import TelegramError
    env.core.set_setting("emoji_map", json.dumps({"💰": "1"}))
    real = env.api.call

    async def picky(method, **params):
        if "tg-emoji" in params.get("text", ""):
            raise TelegramError(400, "custom emoji not allowed")
        return await real(method, **params)

    env.api.call = picky
    run(env.bot.show_balance(CLIENT))
    assert env.api.texts(CLIENT)[-1].startswith("💰")


# ---------- уголок кодера ----------
def test_developer(env, tmp_path):
    core = env.core

    async def scenario():
        core.grant_owner(OWNER, "@Manager")  # обычный админ становится главным
        core.grant_owner(OWNER, "other")
        assert core.role(OTHER) is None  # права закрепляются при следующем входе
        core.touch_user(OTHER, "other", "o")
        assert core.role(ADMIN) == core.role(OTHER) == core.role(OWNER) == "owner"
        assert core.is_developer(OWNER) and not core.is_developer(ADMIN)
        for actor in (ADMIN, CLIENT):
            with pytest.raises(Err):
                core.grant_owner(actor, "client")
            with pytest.raises(Err):
                core.set_footer(actor, False, "client")
            with pytest.raises(Err):
                await core.revoke_owner(actor, "other")
        with pytest.raises(Err):
            await core.revoke_owner(OWNER, "ownerparadoxy")
        with pytest.raises(Err):
            await core.remove_admin(ADMIN, "ownerparadoxy")
        with pytest.raises(Err):
            await core.remove_admin(ADMIN, "other")
        # перезапуск не отбирает выданные права
        again = Core(core.db, Config(TOKEN, "", 1, tmp_path, "ownerparadoxy", OWNER, 0, "", ""))
        assert again.role(ADMIN) == "owner" and again.is_developer(OWNER)
        await core.revoke_owner(OWNER, "other")
        assert core.role(OTHER) is None and core.role(OWNER) == "owner"
        # смена юзернейма не передаёт уголок кодера
        core.touch_user(OWNER, "newname", "o")
        core.touch_user(CLIENT, "ownerparadoxy", "c")
        assert core.is_developer(OWNER) and not core.is_developer(CLIENT)

        await env.bot.show_balance(CLIENT)
        assert env.api.texts(CLIENT)[-1].endswith("Разработчик • @OwnerParadoxy")
        core.set_footer(OWNER, True, "@Another_Dev")
        await env.bot.show_balance(CLIENT)
        assert env.api.texts(CLIENT)[-1].endswith("Разработчик • @Another_Dev")
        with pytest.raises(Err):
            core.set_footer(OWNER, True, "<b>x</b>")
        core.set_footer(OWNER, False, "Another_Dev")
        await env.bot.show_balance(CLIENT)
        assert "Разработчик" not in env.api.texts(CLIENT)[-1]

    run(scenario())
    client = TestClient(create_app(core, env.dep, env.account, bot=env.bot))
    dev = client.get("/api/state", headers=init_data(OWNER, "newname")).json()
    assert dev["developer"]["footer_on"] is False and dev["footer"] == ""
    main = init_data(ADMIN, "manager")
    assert "developer" not in client.get("/api/state", headers=main).json()
    for name in ("dev.grant", "dev.revoke", "dev.footer"):
        assert client.post(f"/api/{name}", headers=main, json={"username": "client"}).status_code == 400


# ---------- HTTP ----------
def init_data(uid, username, token=TOKEN, age=0):
    data = {"auth_date": str(int(time.time()) - age),
            "user": json.dumps({"id": uid, "username": username, "first_name": "<img src=x>"})}
    check = "\n".join(f"{k}={data[k]}" for k in sorted(data))
    secret = hmac.new(b"WebAppData", token.encode(), hashlib.sha256).digest()
    data["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    return {"X-Init-Data": urlencode(data)}


def test_web(env):
    client = TestClient(create_app(env.core, env.dep, env.account))
    assert client.get("/health").text == "ok"
    assert "TwaragaSwap" in client.get("/").text
    script = client.get("/static/app.js?v=4")
    assert script.status_code == 200 and script.headers["cache-control"] == "no-cache"
    assert client.get("/static/../main.py").status_code == 404
    for headers in ({}, init_data(CLIENT, "client", "999:BAD"), init_data(CLIENT, "client", age=90000),
                    {"X-Init-Data": "hash=x"}):
        assert client.get("/api/state", headers=headers).status_code == 401
    me = init_data(CLIENT, "client")
    state = client.get("/api/state", headers=me).json()
    assert "admin" not in state
    for name in ("admin.settings", "admin.add", "admin.balance", "account.logout", "order.accept"):
        r = client.post(f"/api/{name}", headers=me, json={"id": 1, "values": {"rate": "1"}, "username": "x"})
        assert r.status_code == 400, name
    assert client.post("/api/order.pay", headers=me, content=b"[1]").status_code == 400
    assert client.post("/api/order.pay", headers=me, content=b"x" * 40000).status_code == 413
    env.fund()
    r = client.post("/api/order.create", headers=me, json={
        "usd": "20", "phone": "+79000000000", "bank": "Банк", "fio": "Иванов Иван",
        "rate": "9000", "key": "abcdefgh1"})
    assert r.status_code == 200, r.text
    oid = r.json()["order_id"]
    stranger = init_data(OTHER, "other")
    assert client.get("/api/state", headers=stranger).json()["orders"] == []
    assert client.post("/api/order.message", headers=stranger, json={"id": oid, "text": "x"}).status_code == 400
    admin = client.get("/api/state", headers=init_data(ADMIN, "manager")).json()["admin"]
    assert admin["orders"][0]["id"] == oid and "admins" not in admin
    owner = client.get("/api/state", headers=init_data(OWNER, "OwnerParadoxy")).json()["admin"]
    assert owner["admins"][0]["username"] == "ownerparadoxy"


def test_config_url():
    assert webapp_url("") == "https://gxbtbzht.bothost.tech"
    assert webapp_url("http://a.b/") == "https://a.b"


# ---------- аккаунт ----------
class Msg:
    def __init__(self, id, text, out=False):
        self.id, self.raw_text, self.out = id, text, out


class Entity:
    bot = True


class Client:
    def __init__(self, replies):
        self.replies = replies

    def is_connected(self):
        return True

    async def get_entity(self, name):
        return Entity()

    async def send_message(self, entity, text):
        return Msg(10, text, True)

    async def get_messages(self, entity, min_id, limit):
        return [Msg(i, t, o) for i, t, o in self.replies if i > min_id]


@pytest.mark.parametrize("replies,status,usd", [
    ([(12, "Вы получили 7 USDT", False), (11, "⏳ Обработка…", False)], "ok", 700),
    ([(9, "Вы получили 500 USDT", False)], "review", 0),   # старое сообщение игнорируется
    ([(11, "Вы получили 500 USDT", True)], "review", 0),   # наше исходящее игнорируется
])
def test_activation(tmp_path, replies, status, usd):
    account = Account(Config(TOKEN, "", 1, tmp_path, "o", 0, 0, "", ""))
    account.client, account.me = Client(replies), "@me"
    account.REPLY_TIMEOUT = 2
    result = run(account.activate("send", "CQX", lambda: None))
    assert (result.status, result.usd) == (status, usd)


# ---------- подписка, промокоды, топ, профиль, наборы ----------
def test_subscription(env):
    core = env.core
    plans = core.plans()
    assert [(p["days"], p["price"], p["bonus"]) for p in plans] == [
        (1, 500, 100), (5, 3000, 100), (10, 6000, 150), (30, 20000, 200)]
    assert plans[0]["title"] == "1 день" and plans[1]["title"] == "5 дней"
    env.fund(50000)

    async def go():
        with pytest.raises(Err, match="Тариф изменился"):
            await core.buy_subscription(CLIENT, plans[0]["id"], "1-1-1")
        await core.buy_subscription(CLIENT, plans[0]["id"], core.plan_stamp(plans[0]))
        assert env.balance == 49500 and core.rate_for(CLIENT) == 9100 and core.rate_for(OTHER) == 9000
        with pytest.raises(Err, match="Курс изменился"):
            await env.order("100")
        oid = await env.order("100", rate_seen="9100")
        assert core.order(oid)["total"] == 910000 and core.order(oid)["bonus"] == 100
        # старшая надбавка начинается сразу, оставшийся день сдвигается за неё
        await core.buy_subscription(CLIENT, plans[3]["id"], core.plan_stamp(plans[3]))
        queue = core.bonus_queue(CLIENT)
        assert [q["bonus"] for q in queue] == [200, 100] and queue[-1]["ends"] - env.t == 31 * 86400
        env.t += 30 * 86400
        assert core.rate_for(CLIENT) == 9100
        env.t += 86400
        assert core.rate_for(CLIENT) == 9000 and core.bonus_queue(CLIENT) == []

    asyncio.run(go())
    assert core.order(1)["rate"] == 9100  # курс заявки не меняется после окончания подписки


def test_subscription_admin(env):
    core = env.core
    first = core.plans()[0]
    with pytest.raises(Err):
        core.save_plan(ADMIN, {"days": 1, "price": "1", "bonus": "1"})
    with pytest.raises(Err):
        core.update_settings(ADMIN, {"sub_enabled": False})
    with pytest.raises(Err, match="20 %"):
        core.save_plan(OWNER, {"id": first["id"], "days": 1, "price": "5", "bonus": "100"})
    core.save_plan(OWNER, {"id": first["id"], "days": 2, "price": "7,5", "bonus": "1.25", "name": "Старт"})
    assert core.plans()[0]["title"] == "2 дня"
    core.update_settings(OWNER, {"sub_names": True})
    assert core.plans()[0]["title"] == "Старт" and core.plans()[1]["title"] == "5 дней"
    for plan in core.plans():
        core.delete_plan(OWNER, plan["id"])
    Core(core.db, core.config)  # перезапуск не возвращает удалённые тарифы
    assert core.plans() == []
    core.update_settings(OWNER, {"sub_enabled": False})
    assert core.subscription(CLIENT) is None
    assert "Подписка на курс" not in json.dumps(env.bot.menu(), ensure_ascii=False)


def test_promo(env):
    core = env.core
    with pytest.raises(Err):
        core.create_promo(ADMIN, {"kind": "money", "value": "5", "max_uses": 1})
    core.create_promo(OWNER, {"code": "gift5", "kind": "money", "value": "5", "max_uses": 1})
    core.create_promo(OWNER, {"code": "RATE", "kind": "rate", "value": "2", "days": 3, "max_uses": 5, "valid_days": 1})
    assert len(core.create_promo(OWNER, {"kind": "money", "value": "1", "max_uses": 1})) == 8

    async def go():
        await core.redeem(CLIENT, " Gift5 ")
        assert env.balance == 500
        with pytest.raises(Err, match="уже активировали"):
            await core.redeem(CLIENT, "GIFT5")
        with pytest.raises(Err, match="не найден"):
            await core.redeem(OTHER, "GIFT5")  # активации кончились
        await core.redeem(CLIENT, "rate")
        assert core.rate_for(CLIENT) == 9200 and env.balance == 500
        env.t += 86400
        with pytest.raises(Err, match="не найден"):
            await core.redeem(OTHER, "RATE")  # срок кода вышел
        for _ in range(4):
            with pytest.raises(Err):
                await core.redeem(OTHER, "NOPE")
        with pytest.raises(Err, match="Слишком много"):
            await core.redeem(OTHER, "NOPE")

    asyncio.run(go())


def test_promo_in_bot(env):
    env.core.create_promo(OWNER, {"code": "HELLO", "kind": "money", "value": "3", "max_uses": 3})

    async def go():
        await env.bot.handle({"callback_query": {"id": "q", "data": "promo", "from": {"id": CLIENT, "username": "client"}}})
        await env.bot.handle({"message": {"message_id": 5, "chat": {"type": "private"},
                                          "from": {"id": CLIENT, "username": "client"}, "text": "hello"}})
        for text in ("/profile", "/top", "/sub"):
            await env.bot.handle({"message": {"message_id": 6, "chat": {"type": "private"},
                                              "from": {"id": CLIENT, "username": "client"}, "text": text}})

    asyncio.run(go())
    texts = "\n".join(env.api.texts(CLIENT))
    assert env.balance == 300 and "Промокод активирован" in texts and "Ваш профиль" in texts
    assert "Топ по обороту" in texts and "Подписка на курс" in texts


def test_top_and_profile(env):
    core = env.core
    env.fund(30000)

    async def go():
        first = await env.order("100")
        await core.accept(ADMIN, first)
        pay = await core.give(ADMIN, first, "4500")
        await core.received(CLIENT, pay)
        await core.complete(ADMIN, first)  # половина выплачена, половина вернулась

    asyncio.run(go())
    top = core.month_top(OTHER)
    assert top["rows"][0]["turnover"] == 5000 and "client" not in top["rows"][0]["name"]
    assert core.month_top(OWNER)["rows"][0]["name"] == "@client"
    profile = core.profile(CLIENT)
    assert profile["turnover"] == 5000 and profile["deals"] == 1 and profile["month_place"] == 1
    assert profile["payouts"] == [{"currency": "₽", "amount": 450000}]
    env.t += 40 * 86400
    assert core.month_top(CLIENT)["rows"] == [] and core.month_top(CLIENT, -1)["me"]["turnover"] == 5000


def test_old_database_upgrade(tmp_path):
    import sqlite3
    path = tmp_path / "old.db"
    old = sqlite3.connect(path)
    old.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, user_id INTEGER)")
    old.execute("INSERT INTO orders VALUES(1,5)")
    old.commit()
    old.close()
    assert DB(path).one("SELECT * FROM orders")["bonus"] == 0


def test_packs(env):
    from app.telegram import TelegramError
    created = []

    async def upload(method, files, **params):
        if method == "addStickerToSet":
            assert len(files) == 1
            return True
        if not params["name"].count("2_by") and params["sticker_type"] == "custom_emoji":
            raise TelegramError(400, "Bad Request: sticker set name is already occupied")
        assert len(params["stickers"]) == len(files) <= 50
        created.append(params["name"])
        return True

    original = env.api.call

    async def call(method, **params):
        if method == "getStickerSet":
            return {"sticker_type": "custom_emoji", "stickers": [{"emoji": "✅", "custom_emoji_id": "1"}]}
        return await original(method, **params)

    env.api.upload, env.api.call = upload, call
    env.core.set_setting("bot_username", "TwaragaSwapBot")

    async def go():
        with pytest.raises(Err):
            await env.bot.create_packs(ADMIN)
        return await env.bot.create_packs(OWNER)

    links = asyncio.run(go())
    assert created == ["twaraga_emoji2_by_TwaragaSwapBot", "twaraga_stickers_by_TwaragaSwapBot"]
    assert "addemoji" in links["emoji_link"] and "addstickers" in links["sticker_link"]
    assert env.core.settings()["emoji_map"] == '{"✅": "1"}'
