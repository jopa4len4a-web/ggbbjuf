"""Номер карты в реквизитах: необязательное поле рядом с телефоном.
Подключается импортом из main.py и расширяет Core, не меняя остальную логику заявок."""
import re

from .core import Core
from .errors import Err
from .perks import Perks


def _luhn(digits: str) -> bool:
    total = 0
    for i, ch in enumerate(reversed(digits)):
        n = int(ch)
        if i % 2:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


def clean_card(raw) -> str:
    """Пусто: карта не указана. Иначе 13–19 цифр с проверкой контрольной суммы (Luhn)."""
    digits = re.sub(r"[\s\-]", "", str(raw or ""))
    if not digits:
        return ""
    if not re.fullmatch(r"[0-9]{13,19}", digits) or not _luhn(digits):
        raise Err("Номер карты: 16 цифр, проверьте, нет ли опечатки")
    return digits


_create_order = Core.create_order
_save_requisite = Perks.save_requisite


async def create_order(self, user_id, usd_raw, phone, bank, fio, rate_seen, request_key, card=""):
    card = clean_card(card)  # проверяем до списания денег
    order_id = await _create_order(self, user_id, usd_raw, phone, bank, fio, rate_seen, request_key)
    if card:
        self.db.run("UPDATE orders SET card=? WHERE id=? AND user_id=?", card, order_id, user_id)
    return order_id


def save_requisite(self, user_id, phone, bank, fio, card=""):
    card = clean_card(card)
    req_id = _save_requisite(self, user_id, phone, bank, fio)
    if card:
        self.db.run("UPDATE saved_reqs SET card=? WHERE id=? AND user_id=?", card, req_id, user_id)
    return req_id


def requisites(self, user_id):
    return self.db.all("SELECT id,phone,bank,fio,card FROM saved_reqs WHERE user_id=? ORDER BY id DESC", user_id)


Core.create_order = create_order
Perks.save_requisite = save_requisite
Perks.requisites = requisites
