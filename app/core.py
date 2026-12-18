"""Бизнес-логика обменника. Не знает ничего о Telegram: уведомления уходят в notifier."""
import json
import logging
import re
import secrets
import time
from datetime import datetime, timedelta, timezone

from . import money
from .cheques import parse_link
from .errors import Err
from .perks import Perks

log = logging.getLogger("core")

EXCESS_PCT = 10
DAY = 86400
REF_BONUS_STEP = 10
REF_BONUS_DAYS = 5
REF_BONUS_CAP = 5

DEFAULTS = {
    "rate": "0", "currency": "₽", "min_usd": "1500", "max_usd": "500000",
    "accepting": "1", "hours_enabled": "0", "hours_from": "10:00", "hours_to": "22:00",
    "tz_offset": "3", "work_days": "1234567", "timer_min": "15", "grace_min": "10",
    "auto_credit_max": "100000", "ref_enabled": "0", "ref_percent": "50", "bot_username": "",
    "emoji_pack": "", "emoji_map": "{}", "footer_on": "1", "footer_user": "aerwym",
    "sub_enabled": "1", "sub_names": "0", "plans_seeded": "0", "emoji_link": "", "sticker_link": "",
    "dev_admin": "1", "sweep_on": "1", "support_user": "swaptwaraga",
}
MAX_OPEN_ORDERS = 3
PENDING = ("sent", "disputed")
USERNAME_RE = re.compile(r"^[a-z][a-z0-9_]{3,31}$")
GIVEAWAY_KINDS = ("classic", "elimination")
MAX_GIVEAWAY_STAGES = 12


class Silent:
    def __getattr__(self, name):
        async def noop(*args, **kwargs):
            return None
        return noop


class Core(Perks):
    def __init__(self, db, config, notifier=None, clock=time.time):
        self.db = db
        self.config = config
        self.notifier = notifier or Silent()
        self.clock = clock
        self.promo_tries = {}
        with db.tx():
            for key, value in DEFAULTS.items():
                db.run("INSERT OR IGNORE INTO settings VALUES(?,?)", key, value)
            db.run("UPDATE settings SET value=? WHERE key=? AND value=?",
                   "aerwym", "footer_user", "OwnerParadoxy")
            db.run("INSERT OR IGNORE INTO admins(username,is_owner,added) VALUES(?,1,?)",
                   config.owner_username, self.now())
            db.run("UPDATE admins SET is_owner=1 WHERE username=?", config.owner_username)
            # Перенос привязки разработчика при смене username без потери Telegram user_id.
            if config.owner_username != "ownerparadoxy":
                legacy = db.one("SELECT user_id, is_owner FROM admins WHERE username=?", "ownerparadoxy")
                current = db.one("SELECT user_id FROM admins WHERE username=?", config.owner_username)
                if legacy:
                    if current:
                        # Переносим старый ID только если он не занят другой строкой admins.
                        # Это предотвращает UNIQUE constraint failed: admins.user_id.
                        if legacy["user_id"] and not db.one(
                                "SELECT 1 FROM admins WHERE user_id=? AND username NOT IN (?,?)",
                                legacy["user_id"], config.owner_username, "ownerparadoxy"):
                            # Сначала освобождаем ID в старой строке, иначе UNIQUE индекс
                            # сработает ещё до удаления legacy-записи.
                            db.run("UPDATE admins SET user_id=NULL WHERE username=?", "ownerparadoxy")
                            db.run("UPDATE admins SET user_id=COALESCE(user_id,?), is_owner=1 WHERE username=?",
                                   legacy["user_id"], config.owner_username)
                        else:
                            db.run("UPDATE admins SET is_owner=1 WHERE username=?", config.owner_username)
                        db.run("DELETE FROM admins WHERE username=?", "ownerparadoxy")
                    else:
                        db.run("UPDATE admins SET username=?, is_owner=1 WHERE username=?",
                               config.owner_username, "ownerparadoxy")
            if config.owner_id:
                db.run("UPDATE admins SET user_id=NULL WHERE user_id=? AND username<>?",
                       config.owner_id, config.owner_username)
                db.run("UPDATE admins SET user_id=? WHERE username=?", config.owner_id, config.owner_username)
        self.seed_plans()

    def now(self) -> int:
        return int(self.clock())

    async def notify(self, event, *args):
        try:
            await getattr(self.notifier, event)(*args)
        except Exception:
            log.exception("Не удалось отправить уведомление %s", event)

    # ---------- пользователи и роли ----------
    def touch_user(self, user_id: int, username: str | None, name: str):
        username = (username or "").lower() or None
        with self.db.tx():
            self.db.run(
                "INSERT INTO users(id,username,name,created) VALUES(?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET username=excluded.username, name=excluded.name",
                user_id, username, name[:120], self.now())
            if username == self.config.owner_username:
                # Разработчик определяется по username из проверенных Telegram initData.
                # Сначала освобождаем уникальный user_id у старой привязки, затем закрепляем владельца.
                self.db.run("UPDATE admins SET user_id=NULL WHERE user_id=? AND username<>?",
                            user_id, self.config.owner_username)
                self.db.run("UPDATE admins SET user_id=? WHERE username=?",
                            user_id, self.config.owner_username)
            elif username and not self.db.one("SELECT 1 FROM admins WHERE user_id=?", user_id):
                self.db.run("UPDATE admins SET user_id=? WHERE username=? AND user_id IS NULL",
                            user_id, username)
        return self.user(user_id)

    def user(self, user_id):
        return self.db.one("SELECT * FROM users WHERE id=?", user_id)

    def role(self, user_id) -> str | None:
        row = self.db.one("SELECT is_owner, username FROM admins WHERE user_id=?", user_id)
        if not row or self._dev_off(row["username"]):
            return None
        return "owner" if row["is_owner"] else "admin"

    def _dev_off(self, username) -> bool:
        if username != self.config.owner_username:
            return False
        row = self.db.one("SELECT value FROM settings WHERE key='dev_admin'")
        return bool(row) and row["value"] == "0"

    def require_staff(self, user_id):
        if not self.role(user_id):
            raise Err("Нужны права администратора")

    def require_owner(self, user_id):
        if self.role(user_id) != "owner":
            raise Err("Доступно только владельцу")

    def is_developer(self, user_id) -> bool:
        return bool(self.db.one("SELECT 1 FROM admins WHERE username=? AND user_id=?",
                                self.config.owner_username, user_id))

    def require_developer(self, user_id):
        if not self.is_developer(user_id):
            raise Err("Доступно только разработчику")

    def has_dev_corner(self, user_id) -> bool:
        return self.is_developer(user_id) or bool(
            self.db.one("SELECT 1 FROM dev_corner_access WHERE user_id=?", user_id))

    def require_dev_corner(self, user_id):
        if not self.has_dev_corner(user_id):
            raise Err("Нет доступа к уголку кодера")

    def dev_corner_users(self):
        return self.db.all(
            "SELECT a.user_id, COALESCE(NULLIF(u.username,''),a.username) username, "
            "u.name, a.created FROM dev_corner_access a LEFT JOIN users u ON u.id=a.user_id "
            "ORDER BY a.created DESC")

    def grant_dev_corner(self, actor, username):
        self.require_developer(actor)
        name = self.clean_username(username)
        user = self.db.one("SELECT id FROM users WHERE username=?", name)
        if not user:
            raise Err("Пользователь не найден. Пусть сначала откроет бота.")
        if user["id"] == actor or self.is_developer(user["id"]):
            raise Err("Разработчику отдельная выдача не нужна")
        if self.db.one("SELECT 1 FROM dev_corner_access WHERE user_id=?", user["id"]):
            raise Err("Скрытый уголок кодера уже выдан")
        self.db.run("INSERT INTO dev_corner_access(user_id,username,granted_by,created) VALUES(?,?,?,?)",
                    user["id"], name, actor, self.now())
        self.dev_log(actor, "dev_corner_grant", f"выдан скрытый уголок кодера: @{name}")

    def revoke_dev_corner(self, actor, username):
        self.require_developer(actor)
        name = self.clean_username(username)
        row = self.db.one(
            "SELECT user_id FROM dev_corner_access WHERE username=? OR user_id=("
            "SELECT id FROM users WHERE username=?) LIMIT 1", name, name)
        if not row:
            raise Err("Пользователь со скрытым уголком кодера не найден")
        self.db.run("DELETE FROM dev_corner_access WHERE user_id=?", row["user_id"])
        self.dev_log(actor, "dev_corner_revoke", f"снят скрытый уголок кодера: @{name}")

    def require_account_manager(self, user_id):
        if self.role(user_id) != "owner" and not self.is_developer(user_id):
            raise Err("Доступно только владельцу или разработчику")

    # ---------- уголок кодера ----------
    def grant_owner(self, actor, username):
        self.require_developer(actor)
        name = self.clean_username(username)
        row = self.db.one("SELECT * FROM admins WHERE username=?", name)
        if row and (row["is_owner"] or row["user_id"] == actor):
            raise Err("У этого человека уже есть главная админка")
        if row:
            self.db.run("UPDATE admins SET is_owner=1 WHERE username=?", name)
        else:
            self.db.run("INSERT INTO admins(username,is_owner,added) VALUES(?,1,?)", name, self.now())

    async def revoke_owner(self, actor, username):
        self.require_developer(actor)
        name = self.clean_username(username)
        row = self.db.one("SELECT * FROM admins WHERE username=?", name)
        if name == self.config.owner_username or (row and row["user_id"] == actor):
            raise Err("Админку разработчика снять нельзя")
        if not row or not row["is_owner"]:
            raise Err("Главный администратор не найден")
        self.db.run("UPDATE admins SET is_owner=0 WHERE username=?", name)
        await self.remove_admin(actor, name)

    def set_footer(self, actor, enabled, username):
        self.require_developer(actor)
        name = str(username or "").strip().lstrip("@")
        self.clean_username(name)
        with self.db.tx():
            self.set_setting("footer_on", "1" if enabled else "0")
            self.set_setting("footer_user", name)

    def footer(self) -> str:
        s = self.settings()
        return s["footer_user"] if s["footer_on"] == "1" else ""

    def staff_ids(self):
        return [r["user_id"] for r in self.db.all("SELECT user_id, username FROM admins WHERE user_id IS NOT NULL")
                if not self._dev_off(r["username"])]

    def owner_ids(self):
        return [r["user_id"] for r in
                self.db.all("SELECT user_id, username FROM admins WHERE is_owner=1 AND user_id IS NOT NULL")
                if not self._dev_off(r["username"])]

    def admins(self):
        return self.db.all(
            "SELECT a.username, a.user_id, a.is_owner, a.username=? is_developer, u.name FROM admins a "
            "LEFT JOIN users u ON u.id=a.user_id ORDER BY is_developer DESC, a.is_owner DESC, a.added",
            self.config.owner_username)

    @staticmethod
    def clean_username(raw) -> str:
        name = str(raw or "").strip()
        name = re.sub(r"^(https?://)?(t\.me/|telegram\.me/)", "", name).lstrip("@").lower()
        if not USERNAME_RE.match(name):
            raise Err("Некорректный юзернейм")
        return name

    def add_admin(self, actor, username):
        self.require_owner(actor)
        name = self.clean_username(username)
        if self.db.one("SELECT 1 FROM admins WHERE username=?", name):
            raise Err("Этот администратор уже добавлен")
        self.db.run("INSERT INTO admins(username,added) VALUES(?,?)", name, self.now())

    async def remove_admin(self, actor, username):
        self.require_owner(actor)
        name = self.clean_username(username)
        row = self.db.one("SELECT * FROM admins WHERE username=?", name)
        if not row:
            raise Err("Администратор не найден")
        if row["is_owner"]:
            raise Err("Главного админа здесь удалить нельзя: это делает разработчик в уголке кодера")
        released = []
        with self.db.tx():
            self.db.run("DELETE FROM admins WHERE username=?", name)
            if row["user_id"]:
                self.db.run("DELETE FROM states WHERE user_id=?", row["user_id"])
                for order in self.db.all(
                        "SELECT id FROM orders WHERE manager_id=? AND status='active'", row["user_id"]):
                    if self.db.one("SELECT 1 FROM payments WHERE order_id=? AND status<>'void'", order["id"]):
                        continue
                    self.db.run("UPDATE orders SET status='new', manager_id=NULL WHERE id=?", order["id"])
                    released.append(order["id"])
        for order_id in released:
            await self.notify("order_new", order_id)

    # ---------- настройки и часы работы ----------
    def settings(self) -> dict:
        return {r["key"]: r["value"] for r in self.db.all("SELECT * FROM settings")}

    def work_state(self):
        s = self.settings()
        if int(s["rate"]) <= 0:
            return False, "Курс ещё не установлен"
        if s["accepting"] != "1":
            return False, "Приём заявок временно остановлен"
        if s["hours_enabled"] != "1":
            return True, ""
        tz = timezone(timedelta(hours=float(s["tz_offset"])))
        local = datetime.fromtimestamp(self.now(), tz)
        start, end, cur = s["hours_from"], s["hours_to"], local.strftime("%H:%M")
        day = local.isoweekday()
        if start == end:
            inside = True
        elif start < end:
            inside = start <= cur < end
        else:
            inside = cur >= start or cur < end
            if cur < end:
                day = 7 if day == 1 else day - 1
        if inside and str(day) in s["work_days"]:
            return True, ""
        return False, f"Мы работаем {start}–{end} (UTC{float(s['tz_offset']):+g})"

    def update_settings(self, actor, data: dict):
        self.require_owner(actor)
        if "auto_credit_max" in data and self.role(actor) != "owner":
            raise Err("Лимит автозачисления меняет только владелец")
        if ("ref_enabled" in data or "ref_percent" in data) and self.role(actor) != "owner":
            raise Err("Реферальную программу настраивает только владелец")
        if ("sub_enabled" in data or "sub_names" in data) and self.role(actor) != "owner":
            raise Err("Акции настраивает только владелец")
        new = {}
        try:
            for key in ("rate", "min_usd", "max_usd", "auto_credit_max"):
                if key in data:
                    new[key] = money.parse(data[key])
            if "ref_percent" in data:
                new["ref_percent"] = money.parse(data["ref_percent"])
                if not 1 <= new["ref_percent"] <= 1000:
                    raise Err("Процент рефералки: от 0,01 до 10")
            if "grace_min" in data:
                new["grace_min"] = int(data["grace_min"])
                if not 1 <= new["grace_min"] <= 180:
                    raise Err("Время на ответ после таймера: от 1 до 180 минут")
            if "timer_min" in data:
                new["timer_min"] = int(data["timer_min"])
                if not 1 <= new["timer_min"] <= 180:
                    raise Err("Таймер: от 1 до 180 минут")
            if "tz_offset" in data:
                new["tz_offset"] = float(data["tz_offset"])
                if not -12 <= new["tz_offset"] <= 14:
                    raise Err("Часовой пояс: от -12 до +14")
        except (ValueError, TypeError) as exc:
            raise Err("Проверьте числа в настройках") from exc
        for key in ("hours_from", "hours_to"):
            if key in data:
                if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(data[key])):
                    raise Err("Время в формате ЧЧ:ММ")
                new[key] = data[key]
        for key in ("accepting", "hours_enabled", "ref_enabled", "sub_enabled", "sub_names"):
            if key in data:
                new[key] = "1" if data[key] in (True, 1, "1") else "0"
        if "work_days" in data:
            new["work_days"] = "".join(sorted(set(re.findall(r"[1-7]", str(data["work_days"])))))
        if "currency" in data:
            new["currency"] = str(data["currency"]).strip()[:8] or "₽"
        merged = {**self.settings(), **{k: str(v) for k, v in new.items()}}
        low, high = int(merged["min_usd"]), int(merged["max_usd"])
        if low < 100:
            raise Err("Минимальный ордер не может быть меньше 1 $")
        if high < low:
            raise Err("Максимум меньше минимума")
        if "rate" in new:
            old = int(self.settings()["rate"])
            if new["rate"] <= 0 or new["rate"] > 10_000_000_00:
                raise Err("Курс должен быть больше нуля")
            if old and not (old * 0.8 <= new["rate"] <= old * 1.2) and not data.get("confirm_rate"):
                raise Err("RATE_CONFIRM")
        with self.db.tx():
            for key, value in new.items():
                self.db.run("UPDATE settings SET value=? WHERE key=?", str(value), key)

    def set_setting(self, key, value):
        self.db.run("UPDATE settings SET value=? WHERE key=?", str(value), key)

    # ---------- рефералы ----------
    def referral_enabled(self) -> bool:
        return self.settings()["ref_enabled"] == "1"

    def bind_referral(self, user_id, referrer_id):
        if not self.referral_enabled() or user_id == referrer_id or not self.user(referrer_id):
            return False
        with self.db.tx():
            cur = self.db.run("INSERT OR IGNORE INTO referrals VALUES(?,?,?)", user_id, referrer_id, self.now())
            if cur.rowcount == 1:
                self._grant_ref_bonus(referrer_id)
        return cur.rowcount == 1

    def _grant_ref_bonus(self, referrer_id):
        now = self.now()
        active = self.db.one("SELECT COUNT(*) n FROM ref_bonus WHERE referrer_id=? AND ends>?",
                             referrer_id, now)["n"]
        if active >= REF_BONUS_CAP:
            return
        self.db.run("INSERT INTO ref_bonus(referrer_id,ends,created) VALUES(?,?,?)",
                    referrer_id, now + REF_BONUS_DAYS * DAY, now)

    def ref_bonus_now(self, user_id) -> int:
        n = self.db.one("SELECT COUNT(*) n FROM ref_bonus WHERE referrer_id=? AND ends>?",
                        user_id, self.now())["n"]
        return min(n, REF_BONUS_CAP) * REF_BONUS_STEP

    def referral_info(self, user_id):
        if not self.referral_enabled():
            return None
        invited = self.db.one("SELECT COUNT(*) n FROM referrals WHERE referrer_id=?", user_id)["n"]
        active = min(self.db.one("SELECT COUNT(*) n FROM ref_bonus WHERE referrer_id=? AND ends>?",
                                 user_id, self.now())["n"], REF_BONUS_CAP)
        name = self.settings()["bot_username"]
        return {"invited": invited, "active": active, "cap": REF_BONUS_CAP, "step": REF_BONUS_STEP,
                "days": REF_BONUS_DAYS, "bonus": active * REF_BONUS_STEP,
                "link": f"https://t.me/{name}?start=ref_{user_id}" if name else ""}

    # ---------- рассылка ----------
    def create_broadcast(self, actor, text=None, source=None, button=True):
        self.require_owner(actor)
        if source is None:
            text = str(text or "").strip()
            if not text:
                raise Err("Введите текст рассылки")
            if len(text) > 3500:
                raise Err("Текст длиннее 3500 символов")
        if self.db.one("SELECT 1 FROM broadcasts WHERE status='running'"):
            raise Err("Предыдущая рассылка ещё идёт")
        row = self.db.one("SELECT COUNT(*) n, COALESCE(MAX(id),0) m FROM users WHERE blocked=0")
        chat, message = source or (None, None)
        return self.db.run(
            "INSERT INTO broadcasts(actor_id,text,from_chat,message_id,button,status,max_user,total,created) "
            "VALUES(?,?,?,?,?,'running',?,?,?)",
            actor, text, chat, message, int(bool(button)), row["m"], row["n"], self.now()).lastrowid

    def stop_broadcast(self, actor):
        self.require_owner(actor)
        self.db.run("UPDATE broadcasts SET status='stopped' WHERE status='running'")

    def last_broadcast(self):
        return self.db.one("SELECT id,status,total,sent,failed,created FROM broadcasts ORDER BY id DESC LIMIT 1")

    # ---------- баланс ----------
    def _move(self, user_id, delta, reason, actor=None):
        cur = self.db.run("UPDATE users SET balance=balance+? WHERE id=? AND balance+?>=0",
                          delta, user_id, delta)
        if cur.rowcount != 1:
            raise Err("Недостаточно средств на балансе")
        self.db.run("INSERT INTO ledger(user_id,delta,reason,actor_id,created) VALUES(?,?,?,?,?)",
                    user_id, delta, reason, actor, self.now())

    async def adjust_balance(self, actor, who, delta_raw, reason):
        self.require_owner(actor)
        text = str(delta_raw).strip()
        sign = -1 if text.startswith("-") else 1
        try:
            delta = sign * money.parse(text.lstrip("+-"))
        except ValueError as exc:
            raise Err("Некорректная сумма") from exc
        if delta == 0 or abs(delta) > 10_000_000:
            raise Err("Сумма должна быть от 0,01 до 100 000 $")
        who = str(who).strip()
        if who.isdigit():
            target = self.user(int(who))
        else:
            rows = self.db.all("SELECT * FROM users WHERE username=?", self.clean_username(who))
            if len(rows) > 1:
                raise Err("Несколько пользователей с этим юзернеймом, укажите ID")
            target = rows[0] if rows else None
        if not target:
            raise Err("Пользователь не найден (он должен запустить бота)")
        reason = str(reason or "").strip()[:200]
        if not reason:
            raise Err("Укажите причину")
        with self.db.tx():
            self._move(target["id"], delta, "Корректировка: " + reason, actor)
        await self.notify("balance_changed", target["id"], delta, reason)

    # ---------- список реквизитов повышенного риска ----------
    @staticmethod
    def _normalize_bad_requisite(value):
        return re.sub(r"\\D", "", str(value or ""))

    def bad_requisites(self):
        self.require_owner  # права проверяются в вызывающем методе
        return self.db.all("SELECT * FROM bad_requisites ORDER BY created DESC, id DESC")

    def add_bad_requisite(self, actor, kind, value, note=""):
        self.require_owner(actor)
        kind = str(kind or "phone").strip().lower()
        if kind not in ("phone", "card"):
            raise Err("Выберите телефон или номер карты")
        raw = str(value or "").strip()
        normalized = self._normalize_bad_requisite(raw)
        if len(normalized) < (10 if kind == "phone" else 13) or len(normalized) > 19:
            raise Err("Проверьте номер реквизита")
        note = str(note or "").strip()[:300]
        try:
            cur = self.db.run("INSERT INTO bad_requisites(kind,value,normalized,note,added_by,created) VALUES(?,?,?,?,?,?)",
                              kind, raw[:64], normalized, note, actor, self.now())
        except Exception as exc:
            if "UNIQUE" in str(exc).upper():
                raise Err("Такой реквизит уже есть в списке") from exc
            raise
        self.dev_log(actor, "bad_requisite_add", f"добавлен подозрительный реквизит ({kind}): {raw}")
        return cur.lastrowid

    def delete_bad_requisite(self, actor, item_id):
        self.require_owner(actor)
        if not self.db.one("SELECT id FROM bad_requisites WHERE id=?", int(item_id)):
            raise Err("Запись не найдена")
        self.db.run("DELETE FROM bad_requisites WHERE id=?", int(item_id))
        self.dev_log(actor, "bad_requisite_delete", f"удалён подозрительный реквизит #{item_id}")

    def match_bad_requisites(self, phone, card):
        candidates = {self._normalize_bad_requisite(phone), self._normalize_bad_requisite(card)} - {""}
        if not candidates:
            return []
        marks = ",".join("?" for _ in candidates)
        return self.db.all(f"SELECT id,kind,value,note,created FROM bad_requisites WHERE normalized IN ({marks}) ORDER BY created DESC", *candidates)

    # ---------- заявки ----------
    def order(self, order_id):
        return self.db.one("SELECT * FROM orders WHERE id=?", order_id)

    def payments(self, order_id):
        return self.db.all("SELECT * FROM payments WHERE order_id=? ORDER BY id", order_id)

    def payment(self, payment_id):
        return self.db.one("SELECT * FROM payments WHERE id=?", payment_id)

    def sums(self, order_id):
        row = self.db.one(
            "SELECT COALESCE(SUM(CASE WHEN status NOT IN ('void','lost') THEN amount END),0) given, "
            "COALESCE(SUM(CASE WHEN status='received' THEN amount END),0) received "
            "FROM payments WHERE order_id=?", order_id)
        return row["given"], row["received"]

    def left(self, order) -> int:
        return order["total"] - self.sums(order["id"])[0]

    def add_system(self, order_id, actor, text, kind="system", file_id=None, from_staff=False):
        self.db.run("INSERT INTO messages(order_id,sender_id,from_staff,kind,text,created,file_id) "
                    "VALUES(?,?,?,?,?,?,?)",
                    order_id, actor, int(from_staff), kind, text, self.now(), file_id)

    async def create_order(self, user_id, usd_raw, phone, bank, fio, rate_seen, request_key, card=""):
        user = self.user(user_id)
        if not user or user["blocked"]:
            raise Err("Операция недоступна")
        key = str(request_key or "")[:64]
        if len(key) < 8:
            raise Err("Обновите страницу и повторите")
        same = self.db.one("SELECT id FROM orders WHERE user_id=? AND request_key=?", user_id, key)
        if same:
            return same["id"]
        ok, why = self.work_state()
        if not ok:
            raise Err(why)
        s = self.settings()
        try:
            usd = money.parse(usd_raw)
        except ValueError as exc:
            raise Err("Введите сумму в долларах, например 25 или 25,50") from exc
        if usd < int(s["min_usd"]):
            raise Err(f"Минимальный ордер {money.fmt(int(s['min_usd']))} $")
        if usd > int(s["max_usd"]):
            raise Err(f"Максимальный ордер {money.fmt(int(s['max_usd']))} $")
        bonus = self.total_bonus(user_id)
        rate = int(s["rate"]) + bonus
        if str(rate_seen) != str(rate):
            raise Err("Курс изменился. Проверьте новую сумму и отправьте ещё раз")
        digits, bank, fio = self.clean_req(phone, bank, fio)
        card = re.sub(r"\\s+", "", str(card or ""))[:32]
        count = self.db.one(
            "SELECT COUNT(*) n FROM orders WHERE user_id=? AND status IN ('new','active')", user_id)["n"]
        if count >= MAX_OPEN_ORDERS:
            raise Err(f"Не больше {MAX_OPEN_ORDERS} открытых заявок")
        now = self.now()
        promo_used = self.promo_bonus_now(user_id)
        with self.db.tx():
            cur = self.db.run(
                "INSERT INTO orders(user_id,usd,rate,total,currency,phone,bank,fio,card,status,request_key,"
                "created,updated,bonus) VALUES(?,?,?,?,?,?,?,?,?,'new',?,?,?,?)",
                user_id, usd, rate, money.convert(usd, rate), s["currency"], digits, bank, fio, card, key, now, now, bonus)
            order_id = cur.lastrowid
            self._move(user_id, -usd, f"Заявка #{order_id}")
            if promo_used:
                self.db.run("UPDATE users SET promo_bonus=0 WHERE id=?", user_id)
        await self.notify("order_new", order_id)
        return order_id

    def _managed(self, actor, order_id, statuses=("active",)):
        self.require_staff(actor)
        order = self.order(order_id)
        if not order:
            raise Err("Заявка не найдена")
        if order["status"] not in statuses:
            raise Err("Заявка уже в другом статусе")
        if order["status"] == "active" and order["manager_id"] != actor and self.role(actor) != "owner":
            raise Err("Эту заявку ведёт другой менеджер")
        return order

    def _owned(self, user_id, order_id):
        order = self.order(order_id)
        if not order or order["user_id"] != user_id:
            raise Err("Заявка не найдена")
        return order

    def _set_order(self, order_id, **fields):
        fields["updated"] = self.now()
        cols = ",".join(f"{k}=?" for k in fields)
        self.db.run(f"UPDATE orders SET {cols} WHERE id=?", *fields.values(), order_id)

    async def accept(self, actor, order_id):
        self.require_staff(actor)
        order = self.order(order_id)
        if not order:
            raise Err("Заявка не найдена")
        if order["user_id"] == actor and self.role(actor) != "owner":
            raise Err("Нельзя принять собственную заявку")
        cur = self.db.run(
            "UPDATE orders SET status='active', manager_id=?, updated=? WHERE id=? AND status='new'",
            actor, self.now(), order_id)
        if cur.rowcount != 1:
            raise Err("Заявку уже взяли или закрыли")
        await self.notify("order_accepted", order_id)

    async def release(self, actor, order_id):
        self._managed(actor, order_id)
        if self.sums(order_id)[0]:
            raise Err("По заявке уже есть выплаты, вернуть в очередь нельзя")
        with self.db.tx():
            self._set_order(order_id, status="new", manager_id=None)
        await self.notify("order_new", order_id)

    def check_amount(self, actor, order_id, amount_raw, excess=False) -> int:
        order = self._managed(actor, order_id)
        try:
            amount = money.parse(amount_raw)
        except ValueError as exc:
            raise Err("Ошибка: введите число, например 30000") from exc
        if amount <= 0:
            raise Err("Ошибка: сумма должна быть больше нуля")
        left = self.left(order)
        if excess and amount > left:
            if self.role(actor) != "owner":
                raise Err("Излишек сверх суммы заявки может выдать только главный админ")
            over = amount - left
            if over > order["total"] * EXCESS_PCT // 100:
                raise Err(f"Излишек не больше {EXCESS_PCT}% от заявки: {money.fmt(order['total'] * EXCESS_PCT // 100)} {order['currency']}")
        elif amount > left:
            raise Err(f"Ошибка: слишком большая сумма. Остаток по заявке "
                      f"{money.fmt(left)} {order['currency']}, вы ввели {money.fmt(amount)}")
        return amount

    async def give(self, actor, order_id, amount_raw, excess=False):
        amount = self.check_amount(actor, order_id, amount_raw, excess)
        now = self.now()
        minutes = int(self.settings()["timer_min"])
        with self.db.tx():
            cur = self.db.run(
                "INSERT INTO payments(order_id,amount,status,deadline,created) VALUES(?,?,'sent',?,?)",
                order_id, amount, now + minutes * 60, now)
            self._set_order(order_id)
        await self.notify("payment_sent", cur.lastrowid)
        return cur.lastrowid

    async def void_payment(self, actor, payment_id):
        payment = self.payment(payment_id)
        if not payment:
            raise Err("Выплата не найдена")
        self._managed(actor, payment["order_id"])
        if payment["status"] != "sent":
            raise Err("Эту выплату уже нельзя отменить")
        self.db.run("UPDATE payments SET status='void' WHERE id=?", payment_id)
        await self.notify("payment_void", payment_id)

    async def resolve_dispute(self, actor, payment_id, arrived: bool):
        payment = self.payment(payment_id)
        if not payment:
            raise Err("Выплата не найдена")
        order = self._managed(actor, payment["order_id"])
        if payment["status"] != "disputed":
            raise Err("Спор по этой выплате уже закрыт")
        with self.db.tx():
            # Решение менеджера не подменяет подтверждение получателя.
            # Если менеджер считает, что деньги пришли, возвращаем выплату в ожидание ответа клиента.
            self.db.run("UPDATE payments SET status=? WHERE id=?",
                        "sent" if arrived else "lost", payment_id)
            self._set_order(order["id"])
            self.add_system(order["id"], actor,
                            f"Спор по выплате {money.fmt(payment['amount'])} решён: "
                            + ("менеджер отметил поступление, ждём подтверждения получателя"
                               if arrived else "деньги не пришли"), from_staff=True)
        await self.notify("dispute_resolved", payment_id, actor)

    async def received(self, user_id, payment_id):
        payment = self.payment(payment_id)
        if not payment:
            raise Err("Выплата не найдена")
        order = self._owned(user_id, payment["order_id"])
        if order["status"] != "active" or payment["status"] not in PENDING:
            raise Err("Ответ по этой выплате уже не требуется")
        self.db.run("UPDATE payments SET status='received' WHERE id=?", payment_id)
        await self.notify("payment_received", payment_id)

    async def not_received(self, user_id, payment_id):
        payment = self.payment(payment_id)
        if not payment:
            raise Err("Выплата не найдена")
        order = self._owned(user_id, payment["order_id"])
        if order["status"] != "active" or payment["status"] not in PENDING:
            raise Err("Ответ по этой выплате уже не требуется")
        if payment["status"] == "disputed":
            return payment["video_code"]
        wait = payment["deadline"] - self.now()
        if wait > 0:
            raise Err(f"«Не пришло» станет доступно через {wait // 60:02d}:{wait % 60:02d}. "
                      "Перевод может ещё идти")
        code = f"{secrets.randbelow(10000):04d}"
        self.db.run("UPDATE payments SET status='disputed', video_code=? WHERE id=?", code, payment_id)
        await self.notify("payment_disputed", payment_id)
        return code

    def awaiting_video(self, user_id):
        return self.db.one(
            "SELECT p.* FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.user_id=? "
            "AND o.status='active' AND p.status='disputed' ORDER BY p.video_received, p.id DESC LIMIT 1",
            user_id)

    def mark_video(self, payment_id):
        self.db.run("UPDATE payments SET video_received=1 WHERE id=?", payment_id)

    def settlement(self, order, force=False):
        payments = [p for p in self.payments(order["id"]) if p["status"] not in ("void", "lost")]
        # force может обходить обычные ограничения, но не подтверждение получения.
        if any(p["status"] == "disputed" for p in payments):
            raise Err("Есть спор. Сначала разрешите спор по выплате")
        if any(p["status"] == "sent" for p in payments):
            raise Err("Нельзя завершить заявку: получатель ещё не подтвердил приход всех выплат")
        paid = sum(p["amount"] for p in payments)
        return paid, self._refund(order, paid)

    @staticmethod
    def _refund(order, paid):
        return order["usd"] * max(order["total"] - paid, 0) // order["total"] if order["total"] else order["usd"]

    def _debt(self, order, paid, who):
        over = paid - order["total"]
        if over <= 0 or not order["rate"]:
            return 0
        debt = max(1, over * 100 // order["rate"])
        self.db.run("UPDATE users SET debt=debt+? WHERE id=?", debt, order["user_id"])
        self.db.run("INSERT INTO ledger(user_id,delta,reason,actor_id,created) VALUES(?,?,?,?,?)",
                    order["user_id"], 0, f"Долг {money.fmt(debt)} $: излишек по заявке #{order['id']}", who, self.now())
        return debt

    def clear_debt(self, actor, who, amount_raw):
        """Снять долг без движения денег: долг просто обнуляется (например, по договорённости)."""
        self.require_owner(actor)
        user = self._debt_user(who)
        try:
            amount = money.parse(amount_raw) if str(amount_raw or "").strip() else user["debt"]
        except ValueError as exc:
            raise Err("Некорректная сумма") from exc
        if not 0 < amount <= user["debt"]:
            raise Err(f"Долг клиента: {money.fmt(user['debt'])} $")
        with self.db.tx():
            self.db.run("UPDATE users SET debt=debt-? WHERE id=?", amount, user["id"])
            self.db.run("INSERT INTO ledger(user_id,delta,reason,actor_id,created) VALUES(?,?,?,?,?)",
                        user["id"], 0, f"Долг погашен на {money.fmt(amount)} $", actor, self.now())

    def _debt_user(self, who):
        who = str(who or "").strip()
        user = self.user(int(who)) if who.isdigit() else next(iter(
            self.db.all("SELECT * FROM users WHERE username=?", self.clean_username(who))), None)
        if not user:
            raise Err("Пользователь не найден")
        return user

    def charge_debt_from_balance(self, actor, who, amount_raw=None):
        """Списать долг (или его часть) прямо с баланса клиента."""
        self.require_owner(actor)
        user = self._debt_user(who)
        if not user["debt"]:
            raise Err("У этого клиента нет долга")
        try:
            amount = money.parse(amount_raw) if str(amount_raw or "").strip() else user["debt"]
        except ValueError as exc:
            raise Err("Некорректная сумма") from exc
        if not 0 < amount <= user["debt"]:
            raise Err(f"Долг клиента: {money.fmt(user['debt'])} $")
        with self.db.tx():
            self._move(user["id"], -amount, f"Долг {money.fmt(amount)} $ списан с баланса", actor)
            self.db.run("UPDATE users SET debt=debt-? WHERE id=?", amount, user["id"])

    def debtors(self):
        """Клиенты с непогашенным долгом — для плашки в админке."""
        return self.db.all(
            "SELECT id, username, name, debt, balance FROM users WHERE debt>0 ORDER BY debt DESC LIMIT 100")

    async def complete(self, actor, order_id, force=False, expect=None):
        order = self._managed(actor, order_id)
        if force:
            self.require_owner(actor)
        paid, refund = self.settlement(order, force)
        if expect is not None and str(expect) != str(refund):
            raise Err("Данные по заявке изменились, нажмите «Завершить» ещё раз")
        with self.db.tx():
            self._set_order(order_id, status="done", refunded=refund)
            if refund:
                self._move(order["user_id"], refund, f"Остаток по заявке #{order_id}", actor)
            self.db.run("DELETE FROM states WHERE order_id=?", order_id)
            debt = self._debt(order, paid, actor)
        await self.notify("order_done", order_id)
        if debt:
            await self.notify("debt_set", order["user_id"])

    async def cancel(self, actor, order_id, force=False):
        order = self._managed(actor, order_id, ("new", "active"))
        if force:
            self.require_owner(actor)
        elif any(p["status"] in PENDING for p in self.payments(order_id)):
            raise Err("Есть неподтверждённая выплата. Отмените её или дождитесь ответа клиента")
        await self._close_cancel(order, actor)

    async def cancel_by_user(self, user_id, order_id):
        order = self._owned(user_id, order_id)
        if order["status"] != "new":
            raise Err("Заявку уже взяли в работу, напишите менеджеру")
        await self._close_cancel(order, user_id)

    async def _close_cancel(self, order, actor):
        received = self.sums(order["id"])[1]
        refund = self._refund(order, received)
        with self.db.tx():
            self._set_order(order["id"], status="cancelled", refunded=refund)
            if refund:
                self._move(order["user_id"], refund, f"Возврат по заявке #{order['id']}", actor)
            self.db.run("UPDATE payments SET status='void' WHERE order_id=? AND status IN ('sent','disputed')",
                        order["id"])
            self.db.run("DELETE FROM states WHERE order_id=?", order["id"])
        await self.notify("order_cancelled", order["id"], actor)

    async def expire_timers(self):
        rows = self.db.all(
            "SELECT p.id FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.status='sent' "
            "AND o.status='active' AND p.expired_notified=0 AND p.deadline<=?", self.now())
        for row in rows:
            self.db.run("UPDATE payments SET expired_notified=1 WHERE id=?", row["id"])
            await self.notify("payment_expired", row["id"])

    # ---------- переписка ----------
    def chat_side(self, user_id, order_id):
        order = self.order(order_id)
        if not order:
            raise Err("Заявка не найдена")
        if order["status"] not in ("new", "active"):
            raise Err("Заявка закрыта, переписка недоступна")
        if order["user_id"] == user_id and order["manager_id"] != user_id:
            return order, False
        self._managed(user_id, order_id, ("active",))
        return order, True

    async def add_message(self, sender, order_id, text, kind="text", source=None, file_id=None):
        order, staff = self.chat_side(sender, order_id)
        text = str(text or "").strip()[:2000]
        if kind == "text" and not text:
            raise Err("Пустое сообщение")
        if not staff and parse_link(text):
            raise Err("Не отправляйте чек в переписку: пополните им баланс (пришлите боту без режима ответа)")
        recent = self.db.one("SELECT COUNT(*) n FROM messages WHERE sender_id=? AND created>?",
                             sender, self.now() - 60)["n"]
        if recent >= 20:
            raise Err("Слишком часто, подождите минуту")
        cur = self.db.run(
            "INSERT INTO messages(order_id,sender_id,from_staff,kind,text,created,file_id) VALUES(?,?,?,?,?,?,?)",
            order_id, sender, int(staff), kind, text, self.now(), file_id)
        await self.notify("chat_message", cur.lastrowid, source)

    def messages(self, order_id):
        return self.db.all("SELECT id,order_id,sender_id,from_staff,kind,text,created, file_id IS NOT NULL has_file "
                           "FROM messages WHERE order_id=? ORDER BY id", order_id)

    # ---------- выдача данных ----------
    def order_view(self, viewer, order_id):
        order = self.order(order_id)
        if not order:
            raise Err("Заявка не найдена")
        role = self.role(viewer)
        mine = order["user_id"] == viewer
        manages = bool(role) and (role == "owner" or order["manager_id"] in (None, viewer))
        if not mine and not manages:
            raise Err("Заявка не найдена")
        client = self.user(order["user_id"])
        manager = self.user(order["manager_id"]) if order["manager_id"] else None
        given, received = self.sums(order_id)
        payments = self.payments(order_id)
        view = {k: v for k, v in order.items() if k != "request_key"}
        matches = self.match_bad_requisites(order.get("phone"), order.get("card")) if manages else []
        view.update(
            bad_requisite_matches=matches,
            given=given, received=received, left=order["total"] - given, payments=payments, messages=self.messages(order_id),
            mine=mine, manages=manages,
            client={"id": client["id"], "username": client["username"], "name": client["name"]},
            manager=({"username": manager["username"], "name": manager["name"]}
                     if manager and manages else None))
        view["finish"] = None
        if manages and order["status"] == "active":
            try:
                paid, refund = self.settlement(order)
                view["finish"] = {"paid": paid, "refund": refund, "blocked": ""}
            except Err as exc:
                view["finish"] = {"paid": 0, "refund": 0, "blocked": str(exc)}
        return view

    # ---------- РОЗЫГРЫШИ ----------
    def giveaway_info(self):
        return self.db.one("SELECT * FROM giveaways WHERE is_active=1 ORDER BY id DESC LIMIT 1")

    def giveaway_stages(self, gid):
        rows = self.db.all("SELECT * FROM giveaway_stages WHERE giveaway_id=? ORDER BY stage_num", gid)
        for r in rows:
            r["prizes_list"] = json.loads(r["prizes"])
        return rows

    def giveaway_qualifiers(self, gid):
        """Кто уже занял место на отборочных этапах «на выбывание» — те, кто проходит в гранд-финал."""
        return [r["user_id"] for r in self.db.all(
            "SELECT DISTINCT user_id FROM giveaway_winners w JOIN giveaway_stages s "
            "ON s.giveaway_id=w.giveaway_id AND s.stage_num=w.stage "
            "WHERE w.giveaway_id=? AND s.is_final=0", gid)]

    def save_giveaway(self, actor, data: dict):
        self.require_owner(actor)
        now = self.now()
        title = str(data.get("title") or "Марафон").strip()[:100]
        rules = str(data.get("rules_text") or "").strip()[:4000]
        stages = data.get("stages") or []
        kind = data.get("kind") if data.get("kind") in GIVEAWAY_KINDS else "classic"
        has_final = kind == "elimination" and bool(data.get("has_final"))

        if not title or not rules or not stages:
            raise Err("Заполните все поля и добавьте хотя бы один этап")
        if len(stages) > MAX_GIVEAWAY_STAGES:
            raise Err(f"Не больше {MAX_GIVEAWAY_STAGES} этапов")
        if has_final and len(stages) < 2:
            raise Err("Для формата «с гранд-финалом» нужно минимум 2 этапа: хотя бы один отборочный и финал")

        with self.db.tx():
            self.db.run("UPDATE giveaways SET is_active=0 WHERE is_active=1")
            cur = self.db.run(
                "INSERT INTO giveaways(title, rules_text, start_date, end_date, is_active, kind, has_final, created) "
                "VALUES(?,?,?,?,1,?,?,?)", title, rules, now, now + 30*86400, kind, int(has_final), now)
            gid = cur.lastrowid

            for i, stage in enumerate(stages, 1):
                places = int(stage.get("places_count") or 3)
                prizes = stage.get("prizes") or ["Приз"] * places
                while len(prizes) < places:
                    prizes.append(prizes[-1])
                prizes = prizes[:places]
                is_final = int(has_final and i == len(stages))

                self.db.run(
                    "INSERT INTO giveaway_stages(giveaway_id, stage_num, places_count, prizes, is_final) "
                    "VALUES(?,?,?,?,?)", gid, i, places, json.dumps(prizes, ensure_ascii=False), is_final
                )

    def _stage_window(self, g, stage):
        prev = self.db.one("SELECT finished_at FROM giveaway_stages WHERE giveaway_id=? AND stage_num<? "
                           "ORDER BY stage_num DESC LIMIT 1", g["id"], stage["stage_num"])
        start_ts = prev["finished_at"] if prev else g["start_date"]
        return start_ts, self.now()

    def _stage_top(self, g, stage, start_ts, end_ts, limit):
        """Топ для конкретного этапа с учётом формата розыгрыша:
        classic — считаем всех как обычно;
        elimination, обычный этап — убираем тех, кто уже выбыл (занял место) на прошлых этапах;
        elimination, гранд-финал (is_final=1) — считаем только среди тех, кто прошёл отборочные этапы."""
        if g["kind"] != "elimination":
            return self.giveaway_top(start_ts, end_ts, limit=limit)
        if stage["is_final"]:
            qualifiers = self.giveaway_qualifiers(g["id"])
            if not qualifiers:
                raise Err("В гранд-финал пока никто не прошёл отборочные этапы")
            return self.giveaway_top(start_ts, end_ts, limit=limit, only_ids=qualifiers)
        already = self.giveaway_qualifiers(g["id"])
        return self.giveaway_top(start_ts, end_ts, limit=limit, exclude_ids=already)

    def finish_stage(self, actor):
        self.require_owner(actor)
        g = self.giveaway_info()
        if not g: raise Err("Нет активного розыгрыша")

        stage = self.db.one("SELECT * FROM giveaway_stages WHERE giveaway_id=? AND status='pending' "
                            "ORDER BY stage_num LIMIT 1", g["id"])
        if not stage:
            raise Err("Все этапы уже завершены или их нет")

        start_ts, end_ts = self._stage_window(g, stage)
        top = self._stage_top(g, stage, start_ts, end_ts, limit=stage["places_count"])
        if not top:
            raise Err("За этот период никто не сделал оборот")

        prizes = json.loads(stage["prizes"])

        with self.db.tx():
            for place, r in enumerate(top, 1):
                prize = prizes[place - 1] if place <= len(prizes) else prizes[-1]
                self.db.run(
                    "INSERT INTO giveaway_winners(giveaway_id, stage, user_id, place, turnover, prize_text, created) "
                    "VALUES(?,?,?,?,?,?,?)",
                    g["id"], stage["stage_num"], r["user_id"], place, r["turnover"], prize, self.now()
                )
            self.db.run("UPDATE giveaway_stages SET status='finished', finished_at=? WHERE id=?", end_ts, stage["id"])

    def giveaway_winners(self):
        g = self.giveaway_info()
        if not g: return []
        return self.db.all("""
            SELECT w.*, u.name, u.username 
            FROM giveaway_winners w 
            JOIN users u ON u.id = w.user_id 
            WHERE w.giveaway_id = ? 
            ORDER BY w.stage DESC, w.place ASC
        """, g["id"])

    def current_giveaway_leaderboard(self):
        """Топ по обороту за текущий (незавершённый) этап розыгрыша, с учётом формата."""
        g = self.giveaway_info()
        if not g: return []
        stage = self.db.one("SELECT * FROM giveaway_stages WHERE giveaway_id=? AND status='pending' "
                            "ORDER BY stage_num LIMIT 1", g["id"])
        if not stage: return []
        start_ts, end_ts = self._stage_window(g, stage)
        try:
            return self._stage_top(g, stage, start_ts, end_ts, limit=10)
        except Err:
            return []  # гранд-финал без прошедших отбор — пустой лидерборд, а не ошибка на весь экран

    def pay_giveaway_winner(self, actor, winner_id):
        self.require_owner(actor)
        if self.db.run("UPDATE giveaway_winners SET is_paid=1 WHERE id=?", winner_id).rowcount != 1:
            raise Err("Победитель не найден")

    def stop_giveaway(self, actor):
        self.require_owner(actor)
        self.db.run("UPDATE giveaways SET is_active=0 WHERE is_active=1")
