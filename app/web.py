"""HTTP: мини-приложение и его API."""
import hashlib
import hmac
import json
import logging
import time
from pathlib import Path
from urllib.parse import parse_qsl, quote

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import money
from .account import AccountError
from .bot import esc, keyboard
from .core import Err

log = logging.getLogger("web")
STATIC = Path(__file__).resolve().parent.parent / "static"
MAX_BODY = 32_768
AUTH_TTL = 24 * 3600
HEADERS = {
    "Content-Security-Policy": "default-src 'self'; script-src 'self' https://telegram.org; "
                               "style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; "
                               "form-action 'none'; object-src 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


def check_init_data(init_data: str, token: str, now: float):
    """Проверка подписи Telegram WebApp. Возвращает словарь пользователя или None."""
    try:
        data = dict(parse_qsl(init_data, keep_blank_values=True, strict_parsing=True))
        received = data.pop("hash")
        check = "\n".join(f"{k}={data[k]}" for k in sorted(data))
        secret = hmac.new(b"WebAppData", token.encode(), hashlib.sha256).digest()
        expected = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected.encode(), received.encode()):
            return None
        age = now - int(data["auth_date"])
        if not -300 <= age <= AUTH_TTL:
            return None
        user = json.loads(data["user"])
        return user if isinstance(user.get("id"), int) else None
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


def create_app(core, deposits, account, lifespan=None, bot=None, wallet=None):
    db = core.db

    def state(uid):
        s = core.settings()
        ok, why = core.work_state()
        role = core.role(uid)
        data = {
            "user": {"id": uid, "balance": core.user(uid)["balance"], "role": role, "debt": core.user(uid)["debt"]},
            "now": core.now(),
            "settings": {**{k: s[k] for k in ("currency", "min_usd", "max_usd", "timer_min")},
                         "rate": str(core.rate_for(uid)), "base_rate": s["rate"]},
            "profile": core.profile(uid), "subscription": core.subscription(uid),
            "top": {"current": core.month_top(uid), "previous": core.month_top(uid, -1)},
            "footer": core.footer(), "support": s["support_user"], "requisites": core.requisites(uid),
            "open": ok, "closed_reason": why, "deposits_ready": account.ready,
            "deposits": db.all("SELECT id,provider,status,usd,note,created FROM deposits "
                               "WHERE user_id=? ORDER BY updated DESC LIMIT 15", uid),
            "orders": [core.order_view(uid, r["id"]) for r in db.all(
                "SELECT id FROM orders WHERE user_id=? ORDER BY status IN ('new','active') DESC, id DESC "
                "LIMIT 50", uid)],
        }
        
        # Публичная информация о розыгрыше (для всех пользователей, если активен)
        giveaway = core.giveaway_info()
        if giveaway:
            stages_all = core.giveaway_stages(giveaway["id"])
            pending_stage = next((st for st in stages_all if st["status"] == "pending"), None)
            data["giveaway"] = {
                "title": giveaway["title"],
                "rules": giveaway["rules_text"],
                "start_date": giveaway["start_date"],
                "end_date": giveaway["end_date"],
                "kind": giveaway["kind"],
                "has_final": bool(giveaway["has_final"]),
                "winners": core.giveaway_winners(),
                "current_top": core.current_giveaway_leaderboard(),
                "stage_now": pending_stage["stage_num"] if pending_stage else None,
                "stages_total": len(stages_all),
                "current_stage_final": bool(pending_stage and pending_stage["is_final"]),
                "stages": [{"num": st["stage_num"], "places": st["places_count"], "prizes": st["prizes_list"],
                            "status": st["status"], "is_final": bool(st["is_final"])} for st in stages_all],
            }

        referral = core.referral_info(uid)
        if referral:
            data["referral"] = referral
        if role:
            mine = "" if role == "owner" else " AND (manager_id IS NULL OR manager_id=%d)" % uid
            admin = {
                "settings": {k: v for k, v in s.items() if k != "emoji_map"},
                "orders": [core.order_view(uid, r["id"]) for r in db.all(
                    "SELECT id FROM orders WHERE 1=1" + mine +
                    " ORDER BY status IN ('new','active') DESC, id DESC LIMIT 100")],
            }
            if role == "owner":
                admin.update(
                    admins=core.admins(), account=account.status(),
                    review=db.all("SELECT d.*, u.username, u.name FROM deposits d JOIN users u ON u.id=d.user_id "
                                  "WHERE d.status='review' ORDER BY d.id"),
                    broadcast=core.last_broadcast(), plans=core.plans(), promos=core.promos(), richest=core.richest(),
                    emoji_count=len(json.loads(s["emoji_map"])),
                    totals=db.one("SELECT COUNT(*) users, COALESCE(SUM(balance),0) balance FROM users"),
                    turnover=db.one("SELECT COALESCE(SUM(usd),0) amount FROM orders WHERE status='done'")["amount"],
                    debtors=core.debtors(),
                    bad_requisites=core.bad_requisites(),
                    giveaway=giveaway,
                    giveaway_stages=core.giveaway_stages(giveaway["id"]) if giveaway else [],
                    giveaway_winners=core.giveaway_winners(),
                    giveaway_qualifiers=(core.giveaway_qualifiers(giveaway["id"])
                                        if giveaway and giveaway["kind"] == "elimination" else [])
                )
            data["admin"] = admin
        if core.is_developer(uid):
            data["developer"] = {
                "corner_access": core.dev_corner_users(),
                "footer_on": s["footer_on"] == "1", "footer_user": s["footer_user"],
                "owners": [a for a in core.admins() if a["is_owner"]],
                "emoji_link": s["emoji_link"], "sticker_link": s["sticker_link"],
                "admin_on": s["dev_admin"] != "0", "sweep_on": s["sweep_on"] == "1",
                "wallets": wallet.configured() if wallet else {}, "account": account.status()}
        elif core.has_dev_corner(uid):
            data["developer"] = {"corner_only": True, "account": account.status()}
        return data

    async def act(uid, name, body):
        num = lambda key="id": int(body[key])
        if name == "deposit":
            deposits.submit(uid, str(body.get("link", ""))[:300])
        elif name == "order.create":
            return {"order_id": await core.create_order(
                uid, body.get("usd"), body.get("phone"), body.get("bank"), body.get("fio"),
                body.get("rate"), body.get("key"), card=body.get("card"))}
        elif name == "order.cancel_own":
            await core.cancel_by_user(uid, num())
        elif name == "order.accept":
            await core.accept(uid, num())
        elif name == "order.release":
            await core.release(uid, num())
        elif name == "order.pay":
            await core.give(uid, num(), body.get("amount"), body.get("excess") is True)
        elif name == "order.check_pay":
            return {"amount": core.check_amount(uid, num(), body.get("amount"), body.get("excess") is True)}
        elif name == "admin.bad_requisite_add":
            core.add_bad_requisite(uid, body.get("kind"), body.get("value"), body.get("note"))
        elif name == "admin.bad_requisite_delete":
            core.delete_bad_requisite(uid, num())
        elif name == "admin.debt_clear":
            core.clear_debt(uid, body.get("user"), body.get("amount"))
        elif name == "admin.debt_charge":
            core.charge_debt_from_balance(uid, body.get("user"), body.get("amount"))
        elif name == "order.complete":
            await core.complete(uid, num(), bool(body.get("force")), body.get("expect"))
        elif name == "order.cancel":
            await core.cancel(uid, num(), bool(body.get("force")))
        elif name == "order.message":
            await core.add_message(uid, num(), body.get("text"))
        elif name == "payment.received":
            await core.received(uid, num())
        elif name == "payment.not_received":
            await core.not_received(uid, num())
        elif name == "payment.came":
            await core.resolve_dispute(uid, num(), True)
        elif name == "payment.lost":
            await core.resolve_dispute(uid, num(), False)
        elif name == "order.files":
            if not bot:
                raise Err("Бот не запущен")
            await bot.send_files(uid, num())
        elif name == "payment.void":
            await core.void_payment(uid, num())
        elif name == "sub.buy":
            await core.buy_subscription(uid, num(), body.get("expect"))
        elif name == "promo.redeem":
            return {"reward": await core.redeem(uid, body.get("code"))}
        elif name == "admin.plan_save":
            core.save_plan(uid, dict(body.get("plan") or {}))
        elif name == "admin.plan_delete":
            core.delete_plan(uid, num())
        elif name == "admin.promo_create":
            return {"code": core.create_promo(uid, dict(body.get("promo") or {}))}
        elif name == "admin.promo_toggle":
            core.toggle_promo(uid, num(), body.get("enabled") is True)
        elif name == "admin.promo_delete":
            core.delete_promo(uid, num())
        elif name == "dev.packs":
            if not bot:
                raise Err("Бот не запущен")
            return await bot.create_packs(uid, body.get("fresh") is True)
        elif name == "req.save":
            core.save_requisite(uid, body.get("phone"), body.get("bank"), body.get("fio"), card=body.get("card"))
        elif name == "req.delete":
            core.delete_requisite(uid, num())
        elif name == "admin.balance_find":
            return {"found": core.balance_of(uid, body.get("user"))}
        elif name == "dev.admin":
            await core.set_dev_admin(uid, body.get("on") is True)
        elif name == "dev.sweep":
            core.require_developer(uid)
            core.set_setting("sweep_on", "1" if body.get("on") is True else "0")
        elif name == "dev.wallet":
            core.require_developer(uid)
            if not wallet:
                raise Err("Кошельки не подключены")
            return {"wallets": await wallet.balances()}
        elif name == "dev.cheque":
            if not wallet:
                raise Err("Кошельки не подключены")
            return {"link": await core.make_cheque(uid, wallet, body.get("provider"), body.get("amount"))}
        elif name == "dev.scan_cheques":
            core.require_developer(uid)
            return {"found": await account.scan_for_cheques()}
        elif name == "dev.clean":
            core.require_developer(uid)
            from .cheques import BOTS
            count = await account.clean_bots([u for names in BOTS.values() for u in names])
            core.dev_log(uid, "clean", f"удалено сообщений: {count}")
            return {"count": count}
        elif name == "dev.sub_revoke":
            core.require_developer(uid)
            core.revoke_subscription(uid, body.get("user"))
        elif name == "dev.corner_grant":
            core.grant_dev_corner(uid, body.get("username"))
        elif name == "dev.corner_revoke":
            core.revoke_dev_corner(uid, body.get("username"))
        elif name == "dev.grant":
            core.grant_owner(uid, body.get("username"))
        elif name == "dev.revoke":
            await core.revoke_owner(uid, body.get("username"))
        elif name == "dev.export_users":
            core.require_developer(uid)
            if not bot:
                raise Err("Бот не запущен")
            users = db.all("SELECT id, username FROM users ORDER BY id")
            lines = [
                (f"@{row['username']} • {row['id']}" if row["username"]
                 else f"Без username • {row['id']}")
                for row in users
            ]
            content = ("\n".join(lines) if lines else "Пользователей пока нет").encode("utf-8")
            await bot.api.upload(
                "sendDocument",
                {"document": ("users.txt", content, "text/plain")},
                chat_id=uid,
                caption=f"Список пользователей TwaragaSwap · {len(users)}",
            )
            core.dev_log(uid, "users_export", f"экспортировано пользователей: {len(users)}")
            return {"count": len(users)}
        elif name == "dev.footer":
            core.set_footer(uid, body.get("enabled") is True, body.get("username"))
        elif name == "admin.settings":
            core.update_settings(uid, dict(body.get("values") or {}))
        elif name == "admin.add":
            core.add_admin(uid, body.get("username"))
        elif name == "admin.remove":
            await core.remove_admin(uid, body.get("username"))
        elif name == "admin.balance":
            await core.adjust_balance(uid, body.get("user"), body.get("delta"), body.get("reason"))
        elif name == "admin.deposit":
            await deposits.resolve(uid, num(), body.get("decision"), body.get("usd"))
        elif name == "admin.broadcast":
            core.create_broadcast(uid, body.get("text"), button=bool(body.get("button", True)))
        elif name == "admin.broadcast_test":
            core.require_owner(uid)
            text = str(body.get("text") or "").strip()
            if not bot or not 0 < len(text) <= 3500:
                raise Err("Введите текст до 3500 символов")
            markup = keyboard([bot.app_button("🚀 Открыть TwaragaSwap")]) if body.get("button", True) else None
            if not await bot.send(uid, esc(text), markup):
                raise Err("Не удалось отправить. Нажмите /start в боте")
        elif name == "admin.broadcast_stop":
            core.stop_broadcast(uid)
        elif name == "admin.emoji":
            if not bot:
                raise Err("Бот не запущен")
            return {"count": await bot.load_emoji(uid, str(body.get("link", ""))[:200])}
        
        # --- ДЕЙСТВИЯ ДЛЯ РОЗЫГРЫШЕЙ ---
        elif name == "admin.giveaway_save":
            core.save_giveaway(uid, dict(body.get("data") or {}))
        elif name == "admin.giveaway_finish":
            core.finish_stage(uid)
        elif name == "admin.giveaway_pay":
            core.pay_giveaway_winner(uid, num())
        elif name == "admin.giveaway_stop":
            core.stop_giveaway(uid)
        # ---------------------------------------

        elif name.startswith("account."):
            core.require_account_manager(uid)
            if name == "account.send_code":
                await account.send_code(body.get("api_id"), body.get("api_hash"), body.get("phone"))
            elif name == "account.sign_in":
                await account.sign_in(body.get("code", ""), body.get("password", ""))
            elif name == "account.logout":
                await account.logout()
            else:
                raise Err("Неизвестное действие")
        else:
            raise Err("Неизвестное действие")
        return {}

    def authorize(request: Request):
        user = check_init_data(request.headers.get("x-init-data", ""), core.config.bot_token, time.time())
        if not user:
            return None
        name = " ".join(filter(None, [user.get("first_name"), user.get("last_name")])) or "—"
        core.touch_user(user["id"], user.get("username"), name)
        return user["id"]

    def reply(data, status=200):
        return JSONResponse(data, status, headers={"Cache-Control": "no-store", **HEADERS})

    async def api_state(request):
        uid = authorize(request)
        if uid is None:
            return reply({"error": "Откройте приложение из Telegram заново"}, 401)
        return reply(state(uid))

    async def api_action(request):
        uid = authorize(request)
        if uid is None:
            return reply({"error": "Откройте приложение из Telegram заново"}, 401)
        raw = b""
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > MAX_BODY:
                return reply({"error": "Слишком большой запрос"}, 413)
        try:
            body = json.loads(raw or b"{}")
            if not isinstance(body, dict):
                raise ValueError
            result = await act(uid, request.path_params["name"], body)
        except (Err, AccountError) as exc:
            return reply({"error": str(exc)}, 400)
        except (ValueError, KeyError, TypeError, OverflowError):
            return reply({"error": "Некорректный запрос"}, 400)
        except Exception:
            log.exception("action")
            return reply({"error": "Внутренняя ошибка, попробуйте ещё раз"}, 500)
        return reply({"ok": True, **result, "state": state(uid)})

    async def index(request):
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache", **HEADERS})

    async def health(request):
        return PlainTextResponse("ok")

    # ---------- уголок кодера: чаты того же аккаунта, что во вкладке «Аккаунт» ----------
    def dev_uid(request):
        uid = authorize(request)
        if uid is None:
            raise Err("Откройте приложение из Telegram заново")
        core.require_dev_corner(uid)
        return uid

    def chat_id(value):
        try:
            return int(value)
        except (TypeError, ValueError):
            raise Err("Некорректный чат") from None

    async def read_limited(request, limit):
        raw = b""
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > limit:
                raise Err("Слишком большой запрос")
        return raw

    def dev_route(handler):
        async def route(request):
            try:
                return await handler(request, dev_uid(request))
            except (Err, AccountError) as exc:
                return reply({"error": str(exc)}, 400)
            except (ValueError, KeyError, TypeError, OverflowError):
                return reply({"error": "Некорректный запрос"}, 400)
            except Exception:
                log.exception("dev chat")
                return reply({"error": "Внутренняя ошибка, попробуйте ещё раз"}, 500)
        return route

    async def json_body(request):
        body = json.loads(await read_limited(request, MAX_BODY) or b"{}")
        if not isinstance(body, dict):
            raise ValueError
        return body

    async def dev_chats(request, uid):
        return reply({"chats": await account.dialogs()})

    async def dev_history(request, uid):
        q = request.query_params
        return reply({"messages": await account.history(chat_id(q.get("chat")), mark_read=q.get("read") == "1")})

    async def dev_media(request, uid):
        q = request.query_params
        data, mime, name = await account.media(chat_id(q.get("chat")), int(q.get("msg")))
        safe = mime if mime.split("/")[0] in ("image", "video", "audio") and "svg" not in mime else "application/octet-stream"
        return Response(data, media_type=safe, headers={
            "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox", "X-Filename": quote(name)})

    async def dev_send(request, uid):
        body = await json_body(request)
        cid = chat_id(body.get("chat"))
        sent = await account.send_text(cid, body.get("text"), int(body.get("reply_to") or 0))
        core.dev_log(uid, "chat_send", f"{cid}: {str(body.get('text'))[:120]}")
        return reply({"ok": True, "id": sent})

    async def dev_click(request, uid):
        body = await json_body(request)
        cid = chat_id(body.get("chat"))
        answer = await account.click(cid, int(body.get("msg")), str(body.get("data") or ""))
        core.dev_log(uid, "chat_click", f"{cid}: сообщение {body.get('msg')}")
        return reply({"ok": True, **answer})

    async def dev_file(request, uid):
        q = request.query_params
        cid = chat_id(q.get("chat"))
        data = await read_limited(request, account.MAX_UPLOAD)
        sent = await account.send_file(cid, data, q.get("name") or "file", q.get("caption") or "")
        core.dev_log(uid, "chat_file", f"{cid}: {(q.get('name') or 'file')[:80]} ({len(data)} байт)")
        return reply({"ok": True, "id": sent})

    async def dev_read(request, uid):
        body = await json_body(request)
        await account.mark_read(chat_id(body.get("chat")))
        return reply({"ok": True})

    class FreshFiles(StaticFiles):
        """После обновления Telegram должен сразу получить новые файлы."""
        async def get_response(self, path, scope):
            response = await super().get_response(path, scope)
            response.headers["Cache-Control"] = "no-cache"
            return response

    return Starlette(lifespan=lifespan, routes=[
        Route("/", index), Route("/health", health),
        Route("/api/state", api_state, methods=["GET"]),
        Route("/api/dev/chats", dev_route(dev_chats), methods=["GET"]),
        Route("/api/dev/history", dev_route(dev_history), methods=["GET"]),
        Route("/api/dev/media", dev_route(dev_media), methods=["GET"]),
        Route("/api/dev/send", dev_route(dev_send), methods=["POST"]),
        Route("/api/dev/click", dev_route(dev_click), methods=["POST"]),
        Route("/api/dev/file", dev_route(dev_file), methods=["POST"]),
        Route("/api/dev/read", dev_route(dev_read), methods=["POST"]),
        Route("/api/{name}", api_action, methods=["POST"]),
        Mount("/static", FreshFiles(directory=STATIC), name="static"),
    ])
