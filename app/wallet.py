"""Баланс и чеки через официальные API CryptoBot (Crypto Pay) и xRocket Pay.

Токены берутся только из переменных окружения хостинга и нигде не хранятся и не показываются.
"""
import asyncio
import logging

import requests

from . import money
from .errors import Err

log = logging.getLogger("wallet")
TITLES = {"cryptobot": "CryptoBot", "xrocket": "xRocket"}
CRYPTOPAY = "https://pay.crypt.bot/api/"
XROCKET = "https://pay.xrocket.tg/"
ASSET = "USDT"


def _http(method, url, headers, payload):
    return requests.request(method, url, headers=headers, json=payload, timeout=20).json()


class Wallet:
    def __init__(self, config, http=_http):
        self.tokens = {"cryptobot": config.cryptopay_token, "xrocket": config.xrocket_token}
        self.http = http

    def configured(self):
        return {name: bool(token) for name, token in self.tokens.items()}

    async def _call(self, provider, method, url, payload=None):
        token = self.tokens[provider]
        if not token:
            raise Err(f"Токен {TITLES[provider]} не задан в переменных хостинга")
        header = {"Crypto-Pay-API-Token": token} if provider == "cryptobot" else {"Rocket-Pay-Key": token}
        try:
            return await asyncio.to_thread(self.http, method, url, header, payload)
        except (requests.RequestException, ValueError) as exc:
            raise Err(f"Нет связи с {TITLES[provider]}: " + str(exc).replace(token, "***")[:120]) from None

    @staticmethod
    def _error(data):
        error = data.get("error")
        if isinstance(error, dict):
            error = error.get("name") or error.get("code")
        return str(error or data.get("message") or data.get("errors") or "неизвестная ошибка")[:150]

    async def balance(self, provider):
        """[(валюта, сумма строкой)] или бросает Err."""
        if provider == "cryptobot":
            data = await self._call(provider, "GET", CRYPTOPAY + "getBalance")
            if not data.get("ok"):
                raise Err("CryptoBot: " + self._error(data))
            return [(row["currency_code"], str(row["available"])) for row in data["result"]]
        data = await self._call(provider, "GET", XROCKET + "app/info")
        if not data.get("success"):
            raise Err("xRocket: " + self._error(data))
        return [(row["currency"], str(row["balance"])) for row in data["data"].get("balances", [])]

    async def balances(self):
        result = []
        for provider in TITLES:
            item = {"provider": provider, "title": TITLES[provider], "configured": bool(self.tokens[provider]),
                    "items": [], "error": ""}
            if item["configured"]:
                try:
                    item["items"] = [{"asset": a, "amount": v} for a, v in await self.balance(provider)]
                except Err as exc:
                    item["error"] = str(exc)
                except (KeyError, TypeError, AttributeError):
                    item["error"] = "Неожиданный ответ сервиса"
            result.append(item)
        return result

    async def create_cheque(self, provider, cents):
        """Ссылка на одноразовый чек USDT на указанную сумму."""
        amount = money.fmt(cents).replace(" ", "").replace(",", ".")
        try:
            if provider == "cryptobot":
                data = await self._call(provider, "POST", CRYPTOPAY + "createCheck", {"asset": ASSET, "amount": amount})
                if data.get("ok"):
                    return data["result"]["bot_check_url"]
            else:
                data = await self._call(provider, "POST", XROCKET + "multi-cheque", {
                    "currency": ASSET, "chequePerUser": float(amount), "usersNumber": 1, "refProgram": 0,
                    "description": "", "sendNotifications": False})
                if data.get("success"):
                    return data["data"]["link"]
        except (KeyError, TypeError, AttributeError):
            raise Err("Неожиданный ответ сервиса: проверьте баланс, чек мог создаться") from None
        raise Err(f"{TITLES[provider]}: " + self._error(data))
