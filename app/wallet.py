"""Баланс и чеки через Telegram-аккаунт: он сам пишет @send и @xrocket, как человек."""
import asyncio
import logging
import re

from .cheques import parse_link
from .errors import Err

log = logging.getLogger("wallet")
TITLES = {"cryptobot": "CryptoBot", "xrocket": "xRocket"}
BOT_NAME = {"cryptobot": "send", "xrocket": "xrocket"}
WAIT = 15
ASSET = "USDT"

# У CryptoBot и xRocket разные команды для старта создания чека:
# CryptoBot понимает /checks (полностью рабочий сценарий, не трогаем).
# xRocket понимает /cheques (во множественном числе) — на неё и уходим в создание чека.
START_CMD = {"cryptobot": "/checks", "xrocket": "/cheques"}

# Обновили регулярки: добавили "сколько", "create check" и т.д.
AMOUNT_ASK = re.compile(r"сумм|amount|введите|enter|сколько", re.I)
# После суммы CryptoBot просит «количество активаций, чтобы создать мультичек».
# Нам нужен обычный чек на одно использование: ищем его кнопку, а если кнопки нет, отвечаем «1».
ACTIVATIONS_ASK = re.compile(r"(пришлите|введите|укажите|send|enter)[^.]{0,60}(количеств|number of)[^.]{0,20}(активац|activation)", re.I)
SINGLE_BTN = re.compile(r"одноразов|обычн|один раз|единожд|1 актив|one[- ]?time|single|regular|создать чек|create check", re.I)
MULTI_WORD = re.compile(r"мульти|multi", re.I)
ACTIVATIONS_IN_TEXT = re.compile(r"(?:количество\s+активаций|активаций|activations)\s*:\s*\**\s*(\d[\d\s,.]*)", re.I)
# У xRocket после команды может быть отдельный шаг выбора типа чека
# (Персональный / Мульти-чек / Rocket-чек / Доска чеков) — нам нужен именно персональный,
# на одного получателя, как в CryptoBot.
PERSONAL_BTN = re.compile(r"персональн|personal", re.I)
CHEQUE_BTN = re.compile(r"создать чек|cheque|create check|check", re.I)
# "подтвер" — общий префикс и для "Подтвердить" (CryptoBot), и для "Подтверждаю" (xRocket):
# у них разные основы (подтверД- / подтверЖД-), отдельная частица "подтверд" вторую не ловит.
CONFIRM_BTN = re.compile(r"создать|create|подтвер|confirm|далее|next|continue|выпустить", re.I)
ASSET_BTN = re.compile(rf"\b{ASSET}\b", re.I)


def _buttons(message):
    return [b for row in (getattr(message, "buttons", None) or []) for b in row]


def _link_url(message):
    text = message.raw_text or ""
    match = re.search(r"https?://t\.me/\S+", text)
    if match and parse_link(match.group(0)):
        return match.group(0).rstrip(".,)")
    for button in _buttons(message):
        url = getattr(button, "url", "") or ""
        if parse_link(url):
            return url
    return ""


def _activations(text):
    """Сколько активаций у созданного чека, если бот это написал (иначе 0)."""
    match = ACTIVATIONS_IN_TEXT.search(text or "")
    digits = re.sub(r"\D", "", match.group(1)) if match else ""
    return int(digits) if digits else 0


class Wallet:
    def __init__(self, account):
        self.account = account

    def configured(self):
        ready = bool(self.account.ready)
        return {name: ready for name in TITLES}

    # ---------- общение с ботом ----------
    async def _newest(self, entity):
        messages = await self.account.client.get_messages(entity, limit=6)
        incoming = [m for m in messages if not m.out]
        return incoming[0] if incoming else None

    @staticmethod
    def _sig(message):
        return (message.id, message.raw_text, getattr(message, "edit_date", None)) if message else None

    async def _act(self, entity, ids, action):
        """Выполняет действие и ждёт нового или изменённого сообщения бота."""
        before = self._sig(await self._newest(entity))
        sent = await action()
        if sent is not None and getattr(sent, "id", None):
            ids.add(sent.id)
        loop = asyncio.get_running_loop()
        end = loop.time() + WAIT
        while loop.time() < end:
            await asyncio.sleep(1.2)
            message = await self._newest(entity)
            if message and self._sig(message) != before:
                ids.add(message.id)
                return message
        raise Err("Бот не ответил за %d сек. Откройте чат с ним на аккаунте и проверьте вручную" % WAIT)

    async def _press(self, entity, ids, button):
        """Жмёт кнопку: Inline-кнопку (.data) кликом, Reply-кнопку отправкой её текста."""
        if getattr(button, "data", None):
            return await self._act(entity, ids, button.click)
        return await self._act(entity, ids, lambda: self.account.client.send_message(entity, button.text))

    async def _session(self, provider, work):
        account = self.account
        async with account._lock:
            if not account.ready:
                raise Err("Аккаунт не подключён: подключите его на вкладке «Аккаунт»")
            entity = await account.client.get_entity(BOT_NAME[provider])
            ids = set()
            try:
                return await work(entity, ids)
            finally:
                if account.sweep_on() and ids:
                    await account._sweep(entity, sorted(ids))

    # ---------- баланс ----------
    async def balance(self, provider):
        client = self.account.client

        async def work(entity, ids):
            message = await self._act(entity, ids, lambda: client.send_message(entity, "/wallet"))
            return (message.raw_text or "").strip()[:500]

        return await self._session(provider, work)

    async def balances(self):
        result = []
        for provider in TITLES:
            item = {"provider": provider, "title": TITLES[provider], "configured": bool(self.account.ready),
                    "text": "", "error": ""}
            if item["configured"]:
                try:
                    item["text"] = await self.balance(provider)
                except Err as exc:
                    item["error"] = str(exc)
                except Exception as exc:
                    log.exception("Баланс %s", provider)
                    item["error"] = "Не получилось: " + str(exc)[:120]
            result.append(item)
        return result

    # ---------- чек ----------
    async def create_cheque(self, provider, cents):
        """Ссылка на одноразовый чек USDT. Двигается по кнопкам бота, как человек."""
        amount = f"{cents / 100:.2f}".rstrip("0").rstrip(".")
        client = self.account.client

        async def work(entity, ids):
            message = await self._act(entity, ids, lambda: client.send_message(entity, START_CMD[provider]))
            done = set()
            trail = [START_CMD[provider]]  # что именно мы делали: попадает в текст ошибки для диагностики
            for _ in range(10):
                url = _link_url(message)
                if url:
                    # Мультичек на N активаций списал бы сумму N раз: такую ссылку не отдаём.
                    count = _activations(message.raw_text)
                    if count > 1:
                        raise Err(f"{TITLES[provider]}: бот создал мультичек на {count} активаций, "
                                  "а нужен чек на одно использование")
                    return url

                text = message.raw_text or ""
                buttons = _buttons(message)

                # 0. Бот предлагает мультичек («Пришлите количество активаций»). Нужен обычный чек:
                # нажимаем кнопку обычного чека, а если её нет, отвечаем «1» (одна активация).
                if ACTIVATIONS_ASK.search(text):
                    singles = [b for b in buttons if not MULTI_WORD.search(getattr(b, "text", "") or "")]
                    single = buttons_like(singles, SINGLE_BTN, done, "single")
                    if single:
                        done.add("single")
                        trail.append(f"кнопка «{single.text}»")
                        message = await self._press(entity, ids, single)
                    elif "activations" not in done:
                        done.add("activations")
                        trail.append("1")
                        message = await self._act(entity, ids, lambda: client.send_message(entity, "1"))
                    else:
                        break
                    continue

                # 1. Бот спрашивает сумму (если в тексте есть "введите сумму" и нет ещё не нажатой
                # кнопки USDT; "asset" передаём как ключ, чтобы уже нажатая или оставшаяся на
                # экране кнопка не блокировала этот шаг повторно — иначе цикл зависает здесь же)
                if "amount" not in done and AMOUNT_ASK.search(text) \
                        and not buttons_like(buttons, ASSET_BTN, done, "asset"):
                    done.add("amount")
                    trail.append(amount)
                    message = await self._act(entity, ids, lambda: client.send_message(entity, amount))
                    continue

                # 2. Ищем кнопки по порядку: сначала "Персональный" (если есть выбор типа чека,
                # как у xRocket), потом "Создать чек", потом "USDT", потом "Подтвердить"
                pick = None
                for key, pattern in (
                        ("personal", PERSONAL_BTN), ("cheque", CHEQUE_BTN),
                        ("asset", ASSET_BTN), ("confirm", CONFIRM_BTN)):
                    pick = buttons_like(buttons, pattern, done, key)
                    if pick:
                        done.add(key)
                        break

                if not pick:
                    break

                # 3. Жмём кнопку.
                trail.append(f"кнопка «{pick.text}»")
                message = await self._press(entity, ids, pick)

            labels = [getattr(b, "text", "") for b in _buttons(message) if getattr(b, "text", "")]
            raise Err(f"{TITLES[provider]}: не дошли до ссылки на чек. Последний ответ бота: "
                      + (message.raw_text or "—")[:200]
                      + (f" Кнопки: {', '.join(labels)[:150]}." if labels else "")
                      + f" Шаги [v2]: {' → '.join(trail)}")

        return await self._session(provider, work)


def buttons_like(buttons, pattern, done, key=None):
    """Первая кнопка, подходящая под шаблон, если этот шаг ещё не делали."""
    if key is not None and key in done:
        return None
    for button in buttons:
        if getattr(button, "url", None):
            continue
        if pattern.search(getattr(button, "text", "") or ""):
            return button
    return None
