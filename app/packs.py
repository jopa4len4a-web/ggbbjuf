"""Бот сам создаёт эмодзи-пак и стикерпак из картинок в assets/."""
import logging
from pathlib import Path

from .core import Err
from .telegram import TelegramError

log = logging.getLogger("packs")
ASSETS = Path(__file__).resolve().parent.parent / "assets"
KINDS = (  # папка, тип набора, настройка со ссылкой, название, адрес
    ("emoji", "custom_emoji", "emoji_link", "TwaragaSwap Emoji", "addemoji"),
    ("stickers", "regular", "sticker_link", "TwaragaSwap Stickers", "addstickers"),
)


def load(folder):
    """list.txt: «файл эмодзи» в каждой строке."""
    base = ASSETS / folder
    try:
        lines = (base / "list.txt").read_text(encoding="utf-8").split("\n")
        items = [line.split() for line in lines if line.strip()]
        return [(name, emoji, (base / name).read_bytes()) for name, emoji in items]
    except (OSError, ValueError):
        raise Err(f"Нет картинок в assets/{folder}: загрузите эту папку на хостинг") from None


async def create_set(api, user_id, bot_username, folder, kind, title):
    items = load(folder)
    sticker = lambda i: {"sticker": f"attach://f{i}", "format": "static", "emoji_list": [items[i][1]]}
    file = lambda i: (items[i][0], items[i][2], "image/png")
    first = range(min(len(items), 50))  # при создании Telegram принимает до 50 штук
    stickers = [sticker(i) for i in first]
    files = {f"f{i}": file(i) for i in first}
    for number in range(1, 21):  # занятое имя не трогаем, берём следующее
        suffix = "" if number == 1 else str(number)
        name = f"twaraga_{folder}{suffix}_by_{bot_username}"
        try:
            await api.upload("createNewStickerSet", files, user_id=user_id, name=name, title=title,
                             sticker_type=kind, stickers=stickers)
            break
        except TelegramError as exc:
            if "occupied" not in exc.description.lower():
                log.warning("createNewStickerSet: %s", exc)
                raise Err("Telegram не создал набор: " + (exc.description or "нет связи")[:150]) from None
    else:
        raise Err("Все имена наборов заняты")
    for i in range(50, len(items)):
        try:
            await api.upload("addStickerToSet", {f"f{i}": file(i)}, user_id=user_id, name=name, sticker=sticker(i))
        except TelegramError as exc:  # набор уже создан и работает, без этой картинки обойдёмся
            log.warning("addStickerToSet %s: %s", items[i][0], exc)
    return name


async def create(bot, actor, fresh=False):
    """Создаёт то, чего ещё нет (fresh — оба заново), и подключает эмодзи к сообщениям бота."""
    core = bot.core
    core.require_developer(actor)
    username = core.settings()["bot_username"]
    if not username:
        raise Err("Бот ещё не узнал свой юзернейм, повторите через минуту")
    if bot.packing:
        raise Err("Наборы уже создаются, подождите")
    bot.packing = True
    try:
        for folder, kind, key, title, route in KINDS:
            if core.settings()[key] and not fresh:
                continue
            name = await create_set(bot.api, actor, username, folder, kind, title)
            core.set_setting(key, f"https://t.me/{route}/{name}")
        await bot.load_emoji(actor, core.settings()["emoji_link"])
    finally:
        bot.packing = False
    s = core.settings()
    await bot.send(actor, f"✨ <b>Наборы готовы</b>\n\nЭмодзи: {s['emoji_link']}\nСтикеры: {s['sticker_link']}")
    return {"emoji_link": s["emoji_link"], "sticker_link": s["sticker_link"]}
