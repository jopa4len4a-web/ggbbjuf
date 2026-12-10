"""TwaragaSwap: бот + мини-приложение в одном процессе."""
import asyncio
import contextlib
import logging
import sys

import uvicorn

from app import cards as _cards  # noqa: F401  (номер карты в реквизитах: патч применяется при импорте)
from app import config as config_module
from app import core as core_module
from app import forward  # отдельный бот заявок (настройка в уголке кодера)
from app.account import Account
from app.bot import Bot
from app.core import Core
from app.db import DB
from app.deposits import Deposits
from app.telegram import BotAPI
from app.wallet import Wallet
from app.web import create_app

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("main")

core_module.EXCESS_PCT = 10 ** 9  # излишек сверх заявки у главного админа без лимита

_video_text = Bot.video_text
Bot.video_text = staticmethod(lambda code: _video_text(code).replace(
    "\n\n⚠️", "\n6. Если Сбер или Озон — покажите скрытые платежи.\n\n⚠️", 1))

_check_amount = Core.check_amount
Core.check_amount = lambda self, actor, order_id, raw, excess=False: _check_amount(
    self, actor, order_id, raw, excess or self.role(actor) == "owner")  # излишек доступен главному админу и в чате бота


async def timers(core):
    while True:
        try:
            await core.expire_timers()
        except Exception:
            log.exception("timers")
        await asyncio.sleep(5)


def build():
    cfg = config_module.load()
    if not cfg.bot_token:
        sys.exit("Не задан BOT_TOKEN")
    core = Core(DB(cfg.data_dir / "twaraga.db"), cfg)
    forward.install(core)
    account = Account(cfg)
    account.sweep_on = lambda: core.settings()["sweep_on"] == "1"
    wallet = Wallet(account)
    deposits = Deposits(core, account)
    bot = Bot(BotAPI(cfg.bot_token), core, deposits)
    core.notifier = bot
    account.on_large_cheque = bot.large_cheque  # уведомления о чеках из чатов аккаунта

    @contextlib.asynccontextmanager
    async def lifespan(app):
        deposits.recover()

        async def cheque_service():  # вход в аккаунт не задерживает запуск веб-сервера
            await account.start()
            await deposits.worker()

        tasks = [asyncio.create_task(job) for job in (bot.poll(), cheque_service(), timers(core), bot.broadcaster())]
        log.info("Mini App: %s  порт: %s  данные: %s", cfg.url, cfg.port, cfg.data_dir)
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await account.stop()

    web_app = create_app(core, deposits, account, lifespan, bot, wallet)
    forward.mount(web_app, core)
    return cfg, web_app


if __name__ == "__main__":
    cfg, app = build()
    uvicorn.run(app, host="0.0.0.0", port=cfg.port, access_log=False)
