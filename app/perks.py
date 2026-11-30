"""Подписка на курс, промокоды, топ месяца и профиль. Подмешивается в Core."""
import re
import secrets
from datetime import datetime, timedelta, timezone

from . import money
from .errors import Err

DAY = 86400
# (дней, цена в центах, надбавка к курсу в копейках) — стартовые значения, меняются в админке
DEFAULT_PLANS = ((1, 500, 100), (5, 3000, 100), (10, 6000, 150), (30, 20000, 200))
MAX_PLANS = 8
MAX_BONUS = 100_000          # 1000 ₽ к курсу
CODE_RE = re.compile(r"^[A-ZА-ЯЁ0-9_-]{3,24}$")
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
BAD_CODE = "Промокод не найден или уже не действует"
TRIES, TRY_WINDOW = 5, 600


def days_text(n: int) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return f"{n} день"
    if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14):
        return f"{n} дня"
    return f"{n} дней"


def mask(user) -> str:
    """Имя в топе для чужих глаз: юзернеймы клиентов не раскрываются."""
    raw = (user.get("username") or user.get("name") or "").strip()
    if len(raw) < 5:
        return (raw[:1] or "•") + "•••"
    return raw[:2] + "•••" + raw[-1]


class Perks:
    def seed_plans(self):
        """Один раз: удалённые владельцем тарифы после перезапуска не возвращаются."""
        if self.settings()["plans_seeded"] == "1":
            return
        with self.db.tx():
            for days, price, bonus in DEFAULT_PLANS:
                self.db.run("INSERT INTO sub_plans(days,price,bonus) VALUES(?,?,?)", days, price, bonus)
            self.db.run("UPDATE settings SET value='1' WHERE key='plans_seeded'")

    @staticmethod
    def _amount(raw, low, high, error):
        try:
            value = money.parse(raw)
        except ValueError as exc:
            raise Err(error) from exc
        if not low <= value <= high:
            raise Err(error)
        return value

    @staticmethod
    def _int(raw, low, high, error):
        text = str(raw if raw is not None else "").strip()
        if not text.isdecimal() or not low <= int(text) <= high:
            raise Err(error)
        return int(text)

    def _bonus_value(self, raw):
        bonus = self._amount(raw, 1, MAX_BONUS, "Надбавка к курсу: от 0,01 до 1000")
        rate = int(self.settings()["rate"])
        if rate and bonus * 5 > rate:  # защита от опечатки: не больше 20 % курса
            raise Err("Надбавка больше 20 % от курса. Проверьте число")
        return bonus

    # ---------- курс с учётом подписки ----------
    def bonus_now(self, user_id) -> int:
        now = self.now()
        return self.db.one("SELECT COALESCE(MAX(bonus),0) n FROM bonuses WHERE user_id=? AND starts<=? AND ends>?",
                           user_id, now, now)["n"]

    def rate_for(self, user_id) -> int:
        base = int(self.settings()["rate"])
        return base + self.bonus_now(user_id) if base > 0 else 0

    def _add_bonus(self, user_id, bonus, days, source):
        """Внутри tx(). Сначала действует большая надбавка, остальное время не сгорает, а ждёт."""
        now = self.now()
        self.db.run("INSERT INTO bonuses(user_id,bonus,starts,ends,source,created) VALUES(?,?,?,?,?,?)",
                    user_id, bonus, now, now + days * DAY, source, now)
        rows = self.db.all("SELECT * FROM bonuses WHERE user_id=? AND ends>? ORDER BY bonus DESC, starts, id",
                           user_id, now)
        start = now
        for row in rows:
            left = row["ends"] - max(row["starts"], now)
            self.db.run("UPDATE bonuses SET starts=?, ends=? WHERE id=?", start, start + left, row["id"])
            start += left

    def bonus_queue(self, user_id):
        return self.db.all("SELECT bonus,starts,ends,source FROM bonuses WHERE user_id=? AND ends>? ORDER BY starts",
                           user_id, self.now())

    # ---------- тарифы ----------
    def plans(self):
        named = self.settings()["sub_names"] == "1"
        rows = self.db.all("SELECT * FROM sub_plans ORDER BY days, price, id")
        for row in rows:
            row["title"] = row["name"] if named and row["name"] else days_text(row["days"])
        return rows

    def subscription(self, user_id):
        """None, если продажа подписки выключена и купленного времени нет."""
        selling = self.settings()["sub_enabled"] == "1"
        queue = self.bonus_queue(user_id)
        if not selling and not queue:
            return None
        return {"selling": selling, "plans": self.plans() if selling else [],
                "bonus": self.bonus_now(user_id), "queue": queue}

    @staticmethod
    def plan_stamp(plan) -> str:
        return f"{plan['days']}-{plan['price']}-{plan['bonus']}"

    async def buy_subscription(self, user_id, plan_id, expect):
        user = self.user(user_id)
        if not user or user["blocked"]:
            raise Err("Операция недоступна")
        if self.settings()["sub_enabled"] != "1":
            raise Err("Подписка сейчас не продаётся")
        plan = self.db.one("SELECT * FROM sub_plans WHERE id=?", plan_id)
        if not plan or str(expect) != self.plan_stamp(plan):
            raise Err("Тариф изменился. Откройте подписку заново")
        with self.db.tx():
            self._move(user_id, -plan["price"], f"Подписка на курс, {days_text(plan['days'])}")
            self._add_bonus(user_id, plan["bonus"], plan["days"], "sub")
        await self.notify("subscription_bought", user_id, plan)

    def save_plan(self, actor, data: dict):
        self.require_owner(actor)
        days = self._int(data.get("days"), 1, 365, "Срок: от 1 до 365 дней")
        price = self._amount(data.get("price"), 1, 10_000_000, "Цена: от 0,01 до 100 000 $")
        bonus = self._bonus_value(data.get("bonus"))
        name = " ".join(str(data.get("name") or "").split())
        if len(name) > 30:
            raise Err("Название длиннее 30 символов")
        if data.get("id"):
            cur = self.db.run("UPDATE sub_plans SET days=?,price=?,bonus=?,name=? WHERE id=?",
                              days, price, bonus, name, int(data["id"]))
            if cur.rowcount != 1:
                raise Err("Тариф не найден")
        else:
            if len(self.plans()) >= MAX_PLANS:
                raise Err(f"Не больше {MAX_PLANS} тарифов")
            self.db.run("INSERT INTO sub_plans(days,price,bonus,name) VALUES(?,?,?,?)", days, price, bonus, name)

    def delete_plan(self, actor, plan_id):
        self.require_owner(actor)
        if self.db.run("DELETE FROM sub_plans WHERE id=?", plan_id).rowcount != 1:
            raise Err("Тариф не найден")

    # ---------- промокоды ----------
    def create_promo(self, actor, data: dict):
        self.require_owner(actor)
        code = str(data.get("code") or "").strip().upper()
        if not code:
            code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(8))
        if not CODE_RE.match(code):
            raise Err("Код: 3–24 символа, буквы, цифры, - и _")
        if self.db.one("SELECT 1 FROM promos WHERE code=?", code):
            raise Err("Такой промокод уже есть")
        kind = data.get("kind")
        if kind == "money":
            value = self._amount(data.get("value"), 1, 100_000, "Сумма на баланс: от 0,01 до 1000 $")
            days = 0
        elif kind == "rate":
            value = self._bonus_value(data.get("value"))
            days = self._int(data.get("days"), 1, 365, "Срок надбавки: от 1 до 365 дней")
        else:
            raise Err("Выберите тип промокода")
        uses = self._int(data.get("max_uses"), 1, 100_000, "Активаций: от 1 до 100 000")
        valid = self._int(data.get("valid_days") or 0, 0, 3650, "Действует дней: от 0 (без срока) до 3650")
        now = self.now()
        self.db.run("INSERT INTO promos(code,kind,value,days,max_uses,expires,created) VALUES(?,?,?,?,?,?,?)",
                    code, kind, value, days, uses, now + valid * DAY if valid else 0, now)
        return code

    def toggle_promo(self, actor, promo_id, enabled):
        self.require_owner(actor)
        if self.db.run("UPDATE promos SET active=? WHERE id=?", int(bool(enabled)), promo_id).rowcount != 1:
            raise Err("Промокод не найден")

    def delete_promo(self, actor, promo_id):
        self.require_owner(actor)
        if self.db.run("DELETE FROM promos WHERE id=?", promo_id).rowcount != 1:
            raise Err("Промокод не найден")

    def promos(self):
        return self.db.all("SELECT * FROM promos ORDER BY id DESC LIMIT 100")

    async def redeem(self, user_id, raw):
        user = self.user(user_id)
        if not user or user["blocked"]:
            raise Err("Операция недоступна")
        now = self.now()
        # Защита от подбора кодов.
        tries = [t for t in self.promo_tries.get(user_id, []) if t > now - TRY_WINDOW]
        if len(tries) >= TRIES:
            raise Err("Слишком много неверных кодов. Попробуйте через 10 минут")
        code = str(raw or "").strip().upper()[:40]
        promo = self.db.one("SELECT * FROM promos WHERE code=?", code)
        if promo and self.db.one("SELECT 1 FROM promo_uses WHERE promo_id=? AND user_id=?", promo["id"], user_id):
            raise Err("Вы уже активировали этот промокод")
        if (not promo or not promo["active"] or promo["uses"] >= promo["max_uses"]
                or (promo["expires"] and promo["expires"] <= now)):
            self.promo_tries[user_id] = tries + [now]
            raise Err(BAD_CODE)
        if promo["kind"] == "rate" and int(self.settings()["rate"]) <= 0:
            raise Err("Курс ещё не установлен")
        with self.db.tx():
            self.db.run("INSERT INTO promo_uses VALUES(?,?,?)", promo["id"], user_id, now)
            self.db.run("UPDATE promos SET uses=uses+1 WHERE id=?", promo["id"])
            if promo["kind"] == "money":
                self._move(user_id, promo["value"], f"Промокод {code}")
                text = f"+{money.fmt(promo['value'])} $ на баланс"
            else:
                self._add_bonus(user_id, promo["value"], promo["days"], "promo")
                text = (f"+{money.fmt(promo['value'])} {self.settings()['currency']} к курсу "
                        f"на {days_text(promo['days'])}")
        return text

    # ---------- топ месяца ----------
    def month_bounds(self, shift=0):
        """Начало и конец календарного месяца в часовом поясе обменника; shift=-1 — прошлый."""
        tz = timezone(timedelta(hours=float(self.settings()["tz_offset"])))
        local = datetime.fromtimestamp(self.now(), tz)
        index = local.year * 12 + local.month - 1 + shift
        start, end = (datetime((i // 12), i % 12 + 1, 1, tzinfo=tz) for i in (index, index + 1))
        return int(start.timestamp()), int(end.timestamp())

    def month_top(self, viewer, shift=0, limit=10):
        """Оборот — реально обменянные доллары по закрытым заявкам."""
        start, end = self.month_bounds(shift)
        rows = self.db.all(
            "SELECT o.user_id, u.username, u.name, SUM(o.usd-o.refunded) turnover, COUNT(*) deals "
            "FROM orders o JOIN users u ON u.id=o.user_id WHERE o.status IN ('done','cancelled') "
            "AND o.usd>o.refunded AND o.updated>=? AND o.updated<? "
            "GROUP BY o.user_id ORDER BY turnover DESC, MAX(o.updated), o.user_id", start, end)
        staff = bool(self.role(viewer))
        result = {"start": start, "rows": [], "me": None, "participants": len(rows)}
        for place, row in enumerate(rows, 1):
            mine = row["user_id"] == viewer
            if staff or mine:
                shown = "@" + row["username"] if row["username"] else row["name"]
            else:
                shown = mask(row)
            item = {"place": place, "name": shown, "turnover": row["turnover"], "deals": row["deals"], "me": mine}
            if mine:
                result["me"] = item
            if place <= limit:
                result["rows"].append(item)
        return result

    # ---------- профиль ----------
    def profile(self, user_id):
        user = self.user(user_id)
        total = self.db.one(
            "SELECT COALESCE(SUM(usd-refunded),0) turnover, COUNT(*) deals FROM orders "
            "WHERE user_id=? AND status IN ('done','cancelled') AND usd>refunded", user_id)
        payouts = self.db.all(
            "SELECT o.currency, SUM(p.amount) amount FROM payments p JOIN orders o ON o.id=p.order_id "
            "WHERE o.user_id=? AND o.status IN ('done','cancelled') AND p.status IN ('sent','received') "
            "GROUP BY o.currency", user_id)
        extra = sum(money.convert(r["usd"] - r["refunded"], r["bonus"]) for r in self.db.all(
            "SELECT usd,refunded,bonus FROM orders WHERE user_id=? AND bonus>0 AND status IN ('done','cancelled')",
            user_id))
        month = self.month_top(user_id)["me"]
        single = lambda sql: self.db.one(sql, user_id)["n"]
        return {
            "since": user["created"], "turnover": total["turnover"], "deals": total["deals"],
            "average": total["turnover"] // total["deals"] if total["deals"] else 0,
            "payouts": payouts, "bonus_earned": extra,
            "month_turnover": month["turnover"] if month else 0, "month_place": month["place"] if month else 0,
            "deposited": single("SELECT COALESCE(SUM(usd),0) n FROM deposits WHERE user_id=? AND status='credited'"),
            "promos": single("SELECT COUNT(*) n FROM promo_uses WHERE user_id=?"),
        }
