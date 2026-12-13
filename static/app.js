"use strict";
const tg = window.Telegram?.WebApp;
const view = document.getElementById("view");
const drafts = {};
let S = null, tab = "swap", adminTab = "orders", openOrder = null, busy = false;
let skew = 0, signature = "", requestKey = newKey(), version = 0;

function newKey() { return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random(); }

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== false && c !== undefined));
  return el;
}
const card = (...c) => h("div", { class: "card" }, ...c);
const muted = (t) => h("div", { class: "muted" }, t);
const title = (t) => h("h2", {}, t);
const kv = (k, v) => h("div", { class: "kv" }, h("span", {}, k), h("span", {}, String(v)));
const pill = (t, c = "") => h("span", { class: "pill " + c }, t);
const btn = (text, cls, fn, extra = {}) => h("button", { class: cls, type: "button", onclick: fn, ...extra }, text);

function fmt(units) {
  const sign = units < 0 ? "-" : "", n = Math.abs(units), frac = n % 100;
  const whole = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return sign + whole + (frac ? "," + String(frac).padStart(2, "0") : "");
}
function parseUnits(text) {
  const t = String(text || "").replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(t)) return null;
  const [a, b = ""] = t.split(".");
  return Number(a) * 100 + Number(b.padEnd(2, "0"));
}
const when = (ts) => new Date(ts * 1000).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const who = (u) => (u.username ? "@" + u.username : u.name || "ID " + u.id);

function field(key, label, attrs = {}, initial = "") {
  if (!(key in drafts) && initial !== "") attrs.value = initial;
  const input = h("input", { "data-key": key, autocomplete: "off", ...attrs });
  if (key in drafts) input.value = drafts[key];
  input.addEventListener("input", () => { drafts[key] = input.value; input.dispatchEvent(new CustomEvent("draft")); });
  return h("label", {}, label, input);
}
const val = (key, fallback = "") => (key in drafts ? drafts[key] : fallback);

function toast(text, error = false) {
  const t = document.getElementById("toast");
  t.textContent = text; t.className = error ? "err" : ""; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4500);
}
function ask(text) {
  return new Promise((resolve) => {
    if (tg?.initData && tg.isVersionAtLeast?.("6.2")) tg.showConfirm(text.slice(0, 256), resolve);
    else resolve(window.confirm(text));
  });
}

async function api(path, body) {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "X-Init-Data": tg?.initData || "", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: "Сервер не отвечает" }));
  if (!res.ok) { const e = new Error(data.error || "Ошибка"); e.status = res.status; throw e; }
  return data;
}
function apply(state) {
  S = state; skew = state.now - Date.now() / 1000;
  const sig = JSON.stringify({ ...state, now: 0 });
  if (sig !== signature) { signature = sig; render(); }
}
async function act(name, body, success) {
  if (busy) return null;
  busy = true; version++;
  document.body.style.cursor = "progress";
  try {
    const data = await api(name, body);
    if (success) toast(success);
    tg?.HapticFeedback?.notificationOccurred?.("success");
    signature = ""; apply(data.state);
    return data;
  } catch (e) {
    if (e.message === "RATE_CONFIRM") {
      busy = false;
      if (await ask("Курс меняется больше чем на 20%. Точно сохранить?"))
        return act(name, { ...body, values: { ...body.values, confirm_rate: true } }, success);
      return null;
    }
    toast(e.message, true);
    tg?.HapticFeedback?.notificationOccurred?.("error");
    refresh();
    return null;
  } finally { busy = false; document.body.style.cursor = ""; }
}
async function refresh() {
  const v = version;
  try {
    const state = await api("state");
    const key = document.activeElement?.dataset?.key;
    if (S && key && !key.startsWith("msg")) return;
    if (v === version) apply(state);
  } catch (e) {
    if (!S) view.replaceChildren(card(title("Не удалось открыть"), muted(e.message)));
  }
}

const ORDER_STATUS = { new: ["Ждёт менеджера", "blue"], active: ["В работе", "amber"], done: ["Завершена", "green"], cancelled: ["Отменена", "red"] };
const PAY_STATUS = { sent: ["Ждём ответ", "amber"], received: ["Пришло", "green"], disputed: ["Спор", "soft-red"], lost: ["Не дошла", "soft-red"], void: ["Отменена", ""] };
const DEP_STATUS = { queued: ["В очереди", "blue"], processing: ["Проверяется", "amber"], credited: ["Зачислен", "green"], failed: ["Не принят", "red"], review: ["На проверке", "amber"] };

const ICONS = {
  swap: "M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7",
  plus: "M12 5v14M5 12h14",
  list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  gear: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4.5v5M8 14.5v5",
  gift: "M4 11h16v9H4zM3 7h18v4H3zM12 7v13M12 7C9 7 7 6 7 4.5S9.5 2.5 12 7c2.5-4.5 5-4 5-2.5S15 7 12 7z",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20c.7-4 3.6-5.5 7.5-5.5s6.8 1.5 7.5 5.5",
  empty: "M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5",
};
function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}
const empty = (text) => h("div", { class: "empty" }, icon("empty"), muted(text));
function bar(parts, cls = "bar") {
  const el = h("div", { class: cls });
  for (const [share, color] of parts) {
    const seg = h("i", { class: color });
    seg.style.width = Math.max(0, Math.min(100, share * 100)) + "%";
    el.append(seg);
  }
  return el;
}
function copyRow(label, value) {
  return h("button", { class: "copy", type: "button", onclick: async () => {
    try { await navigator.clipboard.writeText(value); toast("Скопировано: " + label.toLowerCase()); }
    catch { toast("Не удалось скопировать, выделите вручную", true); }
  } }, h("span", {}, label), h("b", {}, value), h("em", {}, "копировать"));
}

// ---------- РОЗЫГРЫШИ ДЛЯ КЛИЕНТОВ ----------
function giveawayBanner() {
  const g = S.giveaway;
  if (!g) return null;
  return h("div", { class: "giveaway-banner", onclick: () => go("giveaway") },
    h("div", {}, 
      h("div", { class: "title" }, "🎄 " + g.title),
      h("div", { class: "subtitle" }, "Жми, чтобы узнать детали и призы!")
    ),
    h("div", { class: "arrow" }, "›")
  );
}

function giveawayClientScreen() {
  const g = S.giveaway;
  if (!g) return [card(muted("Розыгрыш не найден"))];

  const lines = String(g.rules || "").split("\n").map(l => l.trim()).filter(Boolean);
  const blocks = [{ title: null, items: [] }];
  const currentBlock = blocks[0];

  lines.forEach(line => {
    // Убираем только старый заголовок «Правила» — сам текст под ним сохраняем.
    if (/^(?:[📜📋📝\s]*)правила\s*:?[\s]*$/i.test(line)) return;
    // Не дублируем общий заголовок секции внутри её содержимого.
    if (/^(?:[📜📋📝\s]*)детали(?:\s+розыгрыша)?\s*:?[\s]*$/i.test(line)) return;
    if (/^[\p{Emoji}\s]+$/u.test(line)) return;

    // Призом считается только явная запись вида «1 место — NFT».
    // Фразы вроде «место в таблице участников» остаются обычным текстом.
    const prizeMatch = line.match(/^(\d+)\s*место\s*[-—:]\s*(.+)$/i);
    if (prizeMatch) {
      const placeNum = Number(prizeMatch[1]);
      const type = placeNum === 1 ? "gold" : placeNum === 2 ? "silver" : placeNum === 3 ? "bronze" : "default";
      currentBlock.items.push({ type: "prize", place: `${placeNum} место`, prize: prizeMatch[2].trim(), cssClass: type });
      return;
    }

    currentBlock.items.push({ type: "text", text: line });
  });

  const renderedBlocks = blocks.map(block => {
    return h("div", { class: "rules-section" },
      block.title ? h("div", { class: "rules-section-title" }, block.title.replace(/\*/g, '')) : null,
      ...block.items.map(item => {
        if (item.type === "text") {
          const parts = item.text.split(/(\*\*.*?\*\*)/g).map(p => p.startsWith("**") ? h("b", {}, p.slice(2, -2)) : p);
          return h("div", { class: "rules-p" }, ...parts);
        } else {
          return h("div", { class: "prize-row " + item.cssClass, style: "display:flex; align-items:center; gap:12px; width:100%;" },
            h("div", { class: "prize-icon", style: "display:flex; align-items:center; justify-content:center; flex:0 0 28px; line-height:1;" }, item.cssClass === "gold" ? "🥇" : item.cssClass === "silver" ? "🥈" : item.cssClass === "bronze" ? "🥉" : "🎁"),
            h("div", { class: "prize-text", style: "display:flex; align-items:baseline; flex-wrap:wrap; column-gap:10px; row-gap:2px; min-width:0;" },
              h("span", { class: "prize-place", style: "white-space:nowrap; font-weight:700;" }, item.place),
              h("span", { class: "prize-name", style: "min-width:0; overflow-wrap:anywhere;" }, item.prize)
            )
          );
        }
      })
    );
  });

  const currentTop = g.current_top || [];

  return [
    btn("‹ Назад", "back", () => go("swap")),
    h("section", { class: "hero", style: "text-align: center; align-items: center;" }, 
      h("div", { class: "huge", style: "font-size: 60px; margin-bottom: -10px;" }, "🎄"),
      h("div", { class: "mid", style: "color: #d4af37;" }, g.title)
    ),
    
    card(title("📋 Детали"),
      h("div", { class: "rules-container" }, ...renderedBlocks)
    ),

    card(title("🔥 Битва за призы (Текущий этап)"), 
      currentTop.length ? currentTop.map((u, i) => {
        const place = i + 1;
        const medal = place === 1 ? "🥇" : place === 2 ? "🥈" : place === 3 ? "🥉" : `${place}.`;
        const isMe = u.user_id === S.user.id;
        return h("div", { class: "rank" + (isMe ? " me" : "") },
          h("b", {}, medal),
          h("span", {}, u.name + (isMe ? " (вы)" : ""), muted(`Оборот: ${fmt(u.turnover)} $`)),
          h("em", {}, place <= 3 ? "🏆" : "")
        );
      }) : empty("Пока никто не сделал оборот на этом этапе. Будь первым!")
    ),

    card(title("🏆 Прошлые победители"), g.winners.length ? g.winners.map(w => {
      const medal = w.place === 1 ? "🥇" : w.place === 2 ? "🥈" : w.place === 3 ? "🥉" : `${w.place}.`;
      return h("div", { class: "winner-row" },
        h("div", { style: "display:flex; align-items:center; gap:10px;" },
          h("div", { class: "winner-place" }, medal),
          h("div", { class: "winner-name" }, w.name || ("ID " + w.user_id), muted(`Этап ${w.stage}`))
        ),
        h("div", { class: "winner-prize" }, w.prize_text)
      );
    }) : empty("Победители появятся после завершения первого этапа!")),
    btn("🚀 Участвовать в марафоне", "primary wide", () => go("swap"), { style: "margin-top: 10px; box-shadow: 0 8px 24px rgba(212,175,55,0.3); color: #101012; font-weight: 900;" })
  ];
}

// ---------- ОСНОВНЫЕ ЭКРАНЫ ----------
function swapScreen() {
  const s = S.settings, rate = Number(s.rate), bal = S.user.balance, min = +s.min_usd;
  const out = h("div", { class: "big accent" });
  const hint = h("div", { class: "hint" });
  const submit = btn("Обменять", "primary wide", createOrder, { id: "swap-btn" });
  const amount = field("usd", "Отдаёте, $", { inputmode: "decimal", placeholder: "0", class: "amount" });
  function recalc() {
    const usd = parseUnits(val("usd"));
    out.textContent = (usd && rate ? fmt(Math.floor((usd * rate) / 100)) : "0") + " " + s.currency;
    let problem = "";
    if (!S.open) problem = S.closed_reason;
    else if (usd === null) problem = val("usd") ? "Введите число" : "";
    else if (usd < min) problem = `Минимальный ордер ${fmt(min)} $`;
    else if (usd > +s.max_usd) problem = `Максимальный ордер ${fmt(+s.max_usd)} $`;
    else if (usd > bal) problem = "Недостаточно средств, пополните баланс чеком";
    hint.textContent = problem;
    submit.disabled = !S.open || !usd || !!problem;
  }
  amount.querySelector("input").addEventListener("draft", recalc);
  recalc();
  const chip = (text, units) => btn(text, "chip", () => { drafts.usd = String(units / 100); render(); });
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "💎 Ваш баланс"),
      h("div", { class: "huge" }, fmt(bal), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, rate ? `1 $ = ${fmt(rate)} ${s.currency}` : "Курс не задан"),
        btn("＋ Пополнить", "light", () => go("deposit"))),
      +s.rate > +s.base_rate ? muted(`⭐ Ваш повышенный курс: базовый ${fmt(+s.base_rate)} + ${fmt(s.rate - s.base_rate)}`) : null),
    debtNotice(),
    giveawayBanner(),
    !S.open && h("div", { class: "notice" }, h("b", {}, "Обмен сейчас закрыт"), muted(S.closed_reason)),
    card(amount,
      h("div", { class: "chips" }, chip(`${fmt(min)} $`, min), chip("50 $", 5000), chip("100 $", 10000), chip("Всё", bal)),
      h("div", { class: "result" }, muted("Вы получите"), out)),
    card(title("🏦 Куда перевести"), savedChips(),
      field("phone", "Номер телефона", { type: "tel", placeholder: "+7 900 000-00-00", maxlength: 24 }),
      field("bank", "Банк", { placeholder: "Название банка", maxlength: 60 }),
      field("fio", "ФИО получателя", { placeholder: "Иванов Иван Иванович", maxlength: 100 })),
    hint, submit,
    subscriptionBlock(),
    supportCard(),
  ];
}
const digitsOf = (v) => String(v || "").replace(/[^\d]/g, "");
function savedChips() {
  if (!S.requisites?.length) return null;
  return h("div", { class: "saved" }, muted("Сохранённые реквизиты"), S.requisites.map((r) => h("div", { class: "saved-row" },
    btn(`${r.bank} · …${digitsOf(r.phone).slice(-4)}`, "chip", () => { drafts.phone = r.phone; drafts.bank = r.bank; drafts.fio = r.fio; render(); }),
    btn("✕", "chip", async () => { if (await ask(`Удалить реквизиты ${r.bank}, ${r.fio}?`)) act("req.delete", { id: r.id }, "Удалено"); }))));
}
function debtNotice() {
  return S.user.debt > 0 ? h("div", { class: "notice" }, h("b", {}, "⚠️ У вас есть долг"), muted("С вами скоро свяжутся по поводу него.")) : null;
}
function supportCard() {
  if (!S.support) return null;
  const link = "https://t.me/" + S.support;
  return card(title("🛟 Поддержка"), muted("Вопросы по обмену, чекам и заявкам"),
    btn("Написать @" + S.support, "primary wide", () => { if (tg?.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); }));
}
async function createOrder() {
  const rate = S.settings.rate, usd = parseUnits(val("usd"));
  const total = fmt(Math.floor((usd * rate) / 100));
  const ok = await ask(`Обменять ${fmt(usd)} $ → ${total} ${S.settings.currency}\n${val("bank")}, ${val("phone")}\n${val("fio")}`);
  if (!ok) return;
  const data = await act("order.create", { usd: val("usd"), phone: val("phone"), bank: val("bank"), fio: val("fio"), rate, key: requestKey }, "Заявка отправлена");
  if (data && !(S.requisites || []).some((r) => digitsOf(r.phone) === digitsOf(val("phone")) && r.bank.toLowerCase() === val("bank").trim().toLowerCase())
      && (S.requisites || []).length < 3 && await ask("Сохранить эти реквизиты для следующего раза?")) {
    await act("req.save", { phone: val("phone"), bank: val("bank"), fio: val("fio") }, "Реквизиты сохранены");
  }
  if (data) { delete drafts.usd; requestKey = newKey(); tab = "orders"; openOrder = { id: data.order_id, mode: "client" }; render(); }
}

function depositScreen() {
  const step = (n, text) => h("div", { class: "step" }, h("b", {}, n), h("span", {}, text));
  return [
    card(title("🧾 Пополнить чеком"),
      step("1", "Создайте чек в @send или @xrocket в USDT"),
      step("2", "Без пароля, подписок и других условий"),
      step("3", "Вставьте ссылку — деньги придут на баланс"),
      field("link", "Ссылка на чек", { placeholder: "https://t.me/send?start=CQ…", inputmode: "url" }),
      !S.deposits_ready && h("div", { class: "notice" }, "Приём чеков временно недоступен"),
      btn("Проверить и зачислить", "primary wide", async () => {
        if (await act("deposit", { link: val("link") }, "Чек принят в проверку")) { delete drafts.link; render(); }
      }, { disabled: !S.deposits_ready })),
    card(title("📂 Мои чеки"), S.deposits.length ? S.deposits.map((d) =>
      h("div", { class: "line" }, h("div", {}, h("b", {}, d.provider === "xrocket" ? "xRocket" : "CryptoBot"), muted(`#${d.id} · ${when(d.created)}`),
        d.status === "failed" && d.note ? muted(d.note) : null),
        pill(DEP_STATUS[d.status][0] + (d.status === "credited" ? ` +${fmt(d.usd)} $` : ""), DEP_STATUS[d.status][1]))) : empty("Здесь появятся ваши чеки")),
  ];
}

function bonusScreen() {
  const r = S.referral, cur = S.settings.currency;
  const step = (e, text) => h("div", { class: "step" }, h("b", {}, e), h("span", {}, text));
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "🎁 Реферальная программа"),
      h("div", { class: "huge" }, "+" + fmt(r.bonus), h("small", {}, " " + cur)),
      h("div", {}, `к курсу прямо сейчас · +${fmt(r.step)} ${cur} на ${r.days} дней за каждого из первых ${r.cap} приглашённых`)),
    h("div", { class: "grid" }, h("div", { class: "card center" }, h("div", { class: "mid" }, String(r.invited)), muted("👥 Приглашено")),
      h("div", { class: "card center" }, h("div", { class: "mid accent" }, `${r.active} из ${r.cap}`), muted("⭐ Сейчас активно"))),
    card(title("🔗 Ваша ссылка"), r.link ? [copyRow("Ссылка", r.link),
      btn("📨 Поделиться", "primary wide", () => {
        const url = "https://t.me/share/url?url=" + encodeURIComponent(r.link) + "&text=" + encodeURIComponent("👑 Обмен чеков в TwaragaSwap");
        if (tg?.openTelegramLink) tg.openTelegramLink(url); else window.open(url, "_blank", "noopener");
      })] : muted("Ссылка появится через минуту")),
    promoCard(),
    card(title("✨ Как это работает"), step("1", "Отправьте ссылку другу"), step("2", "Он впервые запускает бота по ней"), step("3", `Вы получаете +${fmt(r.step)} ${cur} к курсу на ${r.days} дней`)),
  ];
}

function broadcastScreen() {
  const b = S.admin.broadcast, running = b?.status === "running";
  const input = h("textarea", { "data-key": "bc_text", rows: 7, maxlength: 3500, placeholder: "🔥 Новый курс уже в приложении!" });
  input.value = val("bc_text");
  input.addEventListener("input", () => (drafts.bc_text = input.value));
  const check = h("input", { type: "checkbox" });
  check.checked = val("bc_button", true);
  check.addEventListener("change", () => (drafts.bc_button = check.checked));
  const body = () => ({ text: val("bc_text"), button: val("bc_button", true) });
  return [
    card(title("📣 Новая рассылка"), h("label", {}, "Текст сообщения", input),
      h("label", { class: "check" }, check, "Кнопка «Открыть TwaragaSwap»"),
      btn("👀 Отправить себе для проверки", "ghost", () => act("admin.broadcast_test", body(), "Отправлено вам в бот")),
      btn("🚀 Разослать всем", "primary wide", async () => {
        if (await ask(`Отправить сообщение всем пользователям (${S.admin.totals.users})?`))
          if (await act("admin.broadcast", body(), "Рассылка запущена")) { delete drafts.bc_text; render(); }
      }, { disabled: running }),
      muted("Фото или видео: отправьте боту команду /broadcast.")),
    b ? card(h("div", { class: "between" }, title(`Рассылка #${b.id}`), pill({ running: "Идёт", done: "Завершена", stopped: "Остановлена" }[b.status], running ? "amber" : "green")),
      bar([[b.total ? (b.sent + b.failed) / b.total : 1, "green"]]),
      kv("✅ Доставлено", b.sent), kv("🚫 Не доставлено", b.failed), kv("👥 Получателей", b.total),
      running ? btn("Остановить", "red", () => act("admin.broadcast_stop", {}, "Остановлена")) : null) : null,
  ];
}

function referralAdmin() {
  const s = S.admin.settings, on = s.ref_enabled === "1";
  return [card(h("div", { class: "between" }, title("🎁 Реферальная программа"), pill(on ? "Включена" : "Выключена", on ? "green" : "red")),
    muted("За каждого приглашённого друга курс реферера растёт на +0,10 к курсу на 5 дней. Максимум — 5 приглашённых одновременно (+0,50 к курсу). Правило фиксированное, не настраивается."),
    muted("Когда выключена, раздел полностью скрыт у пользователей, новые приглашения не засчитываются. Статистика сохраняется."),
    btn(on ? "Выключить" : "Включить", on ? "red" : "green", () => act("admin.settings", { values: { ref_enabled: !on } }, on ? "Выключена" : "Включена")))];
}

function emojiCard() {
  const name = S.admin.settings.emoji_pack;
  return card(title("✨ Премиум эмодзи в боте"),
    name ? [kv("Набор", name), kv("Эмодзи в наборе", S.admin.emoji_count)] : muted("Сейчас используются обычные эмодзи."),
    field("emoji_link", "Ссылка на набор эмодзи", { placeholder: "t.me/addemoji/название" }),
    muted("Нужен Telegram Premium у владельца бота. Заменяются эмодзи, которые есть в наборе."),
    btn("Применить набор", "primary", async () => {
      if (!val("emoji_link").trim()) return toast("Вставьте ссылку на набор", true);
      const data = await act("admin.emoji", { link: val("emoji_link") }, "Набор подключён");
      if (data) { delete drafts.emoji_link; render(); }
    }),
    name ? btn("Вернуть обычные", "ghost", () => act("admin.emoji", { link: "" }, "Готово")) : null);
}

function daysText(n) {
  if (n % 10 === 1 && n % 100 !== 11) return `${n} день`;
  if ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) return `${n} дня`;
  return `${n} дней`;
}
const day = (ts) => new Date(ts * 1000).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
const forget = (...keys) => { for (const k of keys) delete drafts[k]; signature = ""; };

function subscriptionBlock() {
  const sub = S.subscription;
  if (!sub) return null;
  const cur = S.settings.currency, queue = sub.queue;
  return card(h("div", { class: "between" }, title("⭐ Подписка на курс"), sub.bonus ? pill(`+${fmt(sub.bonus)} ${cur}`, "green") : null),
    queue.length ? h("div", { class: "result" }, h("b", {}, `Ваш курс повышен на ${fmt(sub.bonus)} ${cur}`),
      queue.map((q) => muted(`+${fmt(q.bonus)} ${cur} до ${when(q.ends)}` + (q.starts > S.now ? ` (с ${when(q.starts)})` : ""))))
      : muted("Повышает ваш курс на всё время действия. Оплата с баланса."),
    sub.plans.map((p) => h("button", { class: "plan", type: "button", onclick: async () => {
      if (p.price > S.user.balance) return toast("Недостаточно средств, пополните баланс чеком", true);
      if (await ask(`${p.title}: +${fmt(p.bonus)} ${cur} к курсу на ${daysText(p.days)}.\nСписать ${fmt(p.price)} $ с баланса?`))
        act("sub.buy", { id: p.id, expect: `${p.days}-${p.price}-${p.bonus}` }, "Подписка оформлена");
    } }, h("span", {}, h("b", {}, p.title), muted((p.title === daysText(p.days) ? "" : daysText(p.days) + " · ") + `+${fmt(p.bonus)} ${cur} к курсу`)),
      h("em", {}, fmt(p.price) + " $"))),
    sub.selling && !sub.plans.length ? muted("Тарифы скоро появятся") : null);
}

function promoCard() {
  return card(title("🎟 Промокод"), field("promo", "", { maxlength: 24, placeholder: "Введите промокод", "aria-label": "Промокод", autocapitalize: "characters" }),
    btn("Активировать", "primary wide", async () => {
      if (!val("promo").trim()) return toast("Введите промокод", true);
      const data = await act("promo.redeem", { code: val("promo") });
      if (data) { delete drafts.promo; toast("Промокод активирован: " + data.reward); render(); }
    }));
}

function topCard() {
  const previous = val("top_prev", false), top = previous ? S.top.previous : S.top.current;
  const month = new Date((top.start + 86400) * 1000).toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
  const row = (r) => h("div", { class: "rank" + (r.me ? " me" : "") }, h("b", {}, ["🥇", "🥈", "🥉"][r.place - 1] || String(r.place)),
    h("span", {}, r.name + (r.me ? " (вы)" : ""), muted(`сделок: ${r.deals}`)), h("em", {}, fmt(r.turnover) + " $"));
  const outside = top.me && top.me.place > top.rows.length;
  return card(title("🏆 Топ по обороту"),
    h("div", { class: "tabs" }, btn("Этот месяц", previous ? "" : "on", () => { drafts.top_prev = false; render(); }),
      btn("Прошлый", previous ? "on" : "", () => { drafts.top_prev = true; render(); })),
    muted(month),
    top.rows.map(row),
    outside ? muted("···") : null, outside ? row(top.me) : null,
    top.rows.length ? null : empty("Пока нет завершённых обменов"));
}

function profileScreen() {
  const p = S.profile, cur = S.settings.currency;
  const stat = (value, label) => h("div", { class: "card center" }, h("div", { class: "mid" }, value), muted(label));
  const paid = p.payouts.map((r) => `${fmt(r.amount)} ${r.currency}`).join(", ") || `0 ${cur}`;
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "👤 Ваш оборот за всё время"),
      h("div", { class: "huge" }, fmt(p.turnover), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, p.month_place ? `${p.month_place} место в этом месяце` : "Пока вне топа месяца"), muted("с " + day(p.since)))),
    h("div", { class: "grid" }, stat(String(p.deals), "Сделок"), stat(fmt(p.average) + " $", "Средний обмен"),
      stat(fmt(p.month_turnover) + " $", "Оборот за месяц"), stat(fmt(S.user.balance) + " $", "Баланс")),
    card(title("📊 Статистика"), kv("Получено на карту", paid), kv("Пополнено чеками", fmt(p.deposited) + " $"),
      kv("Выгода от повышенного курса", `${fmt(p.bonus_earned)} ${cur}`),
      S.referral ? kv("Надбавка от рефералов сейчас", `+${fmt(S.referral.bonus)} ${cur}`) : null,
      kv("Активировано промокодов", p.promos), kv("Ваш ID", S.user.id)),
    S.referral ? null : promoCard(),
    debtNotice(),
    topCard(),
    supportCard(),
  ];
}

function promotionsScreen() {
  const s = S.admin.settings, cur = s.currency, on = s.sub_enabled === "1", named = s.sub_names === "1";
  const editor = (plan) => {
    const id = plan ? plan.id : "new", k = (n) => `plan${id}_${n}`;
    const base = plan ? { days: String(plan.days), price: String(plan.price / 100), bonus: String(plan.bonus / 100), name: plan.name } : { days: "", price: "", bonus: "", name: "" };
    const data = () => ({ id: plan?.id, ...Object.fromEntries(Object.entries(base).map(([n, v]) => [n, val(k(n), v)])) });
    const save = async () => {
      if (await act("admin.plan_save", { plan: data() }, plan ? "Тариф сохранён" : "Тариф добавлен")) { forget(k("days"), k("price"), k("bonus"), k("name")); render(); }
    };
    return card(title(plan ? `Тариф: ${plan.title}` : "➕ Новый тариф"),
      h("div", { class: "grid" }, field(k("days"), "Дней", { inputmode: "numeric" }, base.days), field(k("price"), "Цена, $", { inputmode: "decimal" }, base.price)),
      field(k("bonus"), `Надбавка к курсу, ${cur}`, { inputmode: "decimal" }, base.bonus),
      named ? field(k("name"), "Название (пусто — по сроку)", { maxlength: 30 }, base.name) : null,
      btn(plan ? "Сохранить" : "Добавить", "primary wide", save),
      plan ? btn("Удалить тариф", "ghost", async () => { if (await ask(`Удалить тариф «${plan.title}»? Купленные подписки продолжат действовать.`)) act("admin.plan_delete", { id: plan.id }, "Удалён"); }) : null);
  };
  return [
    card(h("div", { class: "between" }, title("⭐ Подписка на курс"), pill(on ? "Продаётся" : "Выключена", on ? "green" : "red")),
      muted("Блок покупки находится внизу главной страницы. Если выключить, купленное время у клиентов сохранится."),
      btn(on ? "Выключить продажу" : "Включить продажу", on ? "red" : "green", () => act("admin.settings", { values: { sub_enabled: !on } }, "Сохранено"))),
    card(title("🏷 Названия тарифов"), h("div", { class: "tabs" },
      btn((named ? "" : "✓ ") + "Без названий", named ? "" : "on", () => act("admin.settings", { values: { sub_names: false } }, "Показываются сроки")),
      btn((named ? "✓ " : "") + "Свои названия", named ? "on" : "", () => act("admin.settings", { values: { sub_names: true } }, "Впишите названия в тарифах"))),
      muted(named ? "Название редактируется в каждом тарифе ниже." : "Клиенты видят срок: «1 день», «5 дней».")),
    S.admin.plans.map(editor),
    S.admin.plans.length < 8 ? editor(null) : null,
  ];
}

function promoAdmin() {
  const cur = S.admin.settings.currency, kind = val("pr_kind", "money");
  const keys = ["pr_code", "pr_value", "pr_uses", "pr_valid"];
  const pick = (k, name) => btn(name, kind === k ? "on" : "", () => { drafts.pr_kind = k; delete drafts.pr_value; render(); });
  const reward = (p) => (p.kind === "money" ? `+${fmt(p.value)} $ на баланс` : `+${fmt(p.value)} ${cur} к курсу на следующий обмен`);
  return [
    card(title("➕ Новый промокод"), h("div", { class: "tabs" }, pick("money", "$ на баланс"), pick("rate", "Надбавка к курсу")),
      field("pr_code", "Код (пусто — придумать случайный)", { maxlength: 24, placeholder: "WINTER" }),
      field("pr_value", kind === "money" ? "Сумма, $" : `Надбавка, ${cur}`, { inputmode: "decimal" }),
      kind === "rate" ? muted("Действует одноразово: на один ближайший обмен покупателя.") : null,
      h("div", { class: "grid" }, field("pr_uses", "Активаций всего", { inputmode: "numeric" }, "1"), field("pr_valid", "Код живёт дней (0 — всегда)", { inputmode: "numeric" }, "0")),
      btn("Создать", "primary wide", async () => {
        const promo = { kind, code: val("pr_code"), value: val("pr_value"), max_uses: val("pr_uses", "1"), valid_days: val("pr_valid", "0") };
        if (!await ask(`Создать промокод: ${kind === "money" ? promo.value + " $" : "+" + promo.value + " " + cur + " на следующий обмен"}, активаций: ${promo.max_uses}?`)) return;
        const data = await act("admin.promo_create", { promo });
        if (data) { forget(...keys); toast("Создан промокод " + data.code); render(); }
      })),
    S.admin.promos.length ? S.admin.promos.map((p) => {
      const dead = p.uses >= p.max_uses ? "Израсходован" : p.expires && p.expires <= S.now ? "Истёк" : "";
      return card(copyRow("Промокод", p.code),
        h("div", { class: "between" }, h("b", {}, reward(p)), pill(dead || (p.active ? "Активен" : "Отключён"), !dead && p.active ? "green" : "red")),
        muted(`Активаций: ${p.uses} из ${p.max_uses}` + (p.expires ? ` · до ${when(p.expires)}` : "")),
        h("div", { class: "row" }, btn(p.active ? "Отключить" : "Включить", "ghost", () => act("admin.promo_toggle", { id: p.id, enabled: !p.active }, "Сохранено")),
          btn("Удалить", "red", async () => { if (await ask(`Удалить промокод ${p.code}?`)) act("admin.promo_delete", { id: p.id }, "Удалён"); })));
    }) : card(empty("Промокодов пока нет")),
  ];
}

function packsCard() {
  const d = S.developer, ready = d.emoji_link && d.sticker_link;
  const open = (link) => { if (tg?.initData && tg.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); };
  const make = async (fresh) => {
    if (!await ask(fresh ? "Создать новые наборы из картинок? Старые останутся в Telegram." : "Создать эмодзи-пак и стикерпак от имени бота? Это займёт около минуты.")) return;
    toast("Создаю наборы, подождите…");
    await act("dev.packs", { fresh }, "Наборы готовы");
  };
  return card(title("🎨 Эмодзи и стикеры"), muted("Бот сам создаст наборы с творожком и подключит эмодзи к сообщениям. Владельцем будете вы."),
    d.emoji_link ? [copyRow("Эмодзи-пак", d.emoji_link), btn("Открыть эмодзи", "ghost", () => open(d.emoji_link))] : null,
    d.sticker_link ? [copyRow("Стикерпак", d.sticker_link), btn("Открыть стикеры", "ghost", () => open(d.sticker_link))] : null,
    btn(ready ? "Создать заново" : "Создать эмодзи-пак и стикерпак", ready ? "ghost" : "primary wide", () => make(Boolean(ready))),
    muted("Чтобы эмодзи отображались в сообщениях бота, владельцу бота может требоваться Telegram Premium."));
}

function orderBar(o) {
  const disputed = o.payments.filter((p) => p.status === "disputed").reduce((sum, p) => sum + p.amount, 0);
  return bar([
    [o.received / o.total, "green"],
    [disputed / o.total, "soft-red"],
    [Math.max(0, o.given - o.received - disputed) / o.total, "amber"]
  ]);
}

function orderList(orders, mode) {
  if (!orders.length) return [card(empty("Заявок пока нет"))];
  
  return orders.map((o) => {
    const isDisputed = o.payments.some((p) => p.status === "disputed") && o.status === "active";
    const cardClass = `card item ${o.status}${isDisputed ? ' disputed' : ''}`;

    return h("div", { class: cardClass, onclick: () => { openOrder = { id: o.id, mode }; render(); scrollTo(0, 0); } },
      h("div", { class: "between" }, h("b", {}, `#${o.id}` + (mode === "staff" ? " · " + who(o.client) : "")), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(o.total)} ${o.currency}`), muted(`${fmt(o.usd)} $ · ${when(o.created)}`)),
      o.status === "active" ? [orderBar(o), h("div", { class: "left-line" }, `🧮 Остаток: ${fmt(o.left)} ${o.currency}`)] : null,
      o.refunded ? muted(`↩ Возвращено на баланс ${fmt(o.refunded)} $`) : null,
      isDisputed ? pill("Спор: не пришло", "soft-red") : null
    );
  });
}

function steps(o) {
  const at = { new: 0, active: o.given ? 2 : 1, done: 3 }[o.status];
  if (at === undefined) return null;
  return h("div", { class: "track" }, ["Создана", "Принята", "Выплата", "Готово"].map((name, i) =>
    h("div", { class: i <= at && (i !== 2 || o.given) ? "on" : "" }, h("i", {}), h("span", {}, name))));
}

function orderScreen(o, mode) {
  const staff = mode === "staff" && o.manages;
  const active = o.status === "active";
  const left = o.left;
  const out = [
    btn("‹ Назад", "back", () => { openOrder = null; render(); }),
    h("section", { class: "hero " + o.status }, h("div", { class: "between" }, h("b", {}, `Заявка #${o.id}`), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "huge" }, fmt(o.total), h("small", {}, " " + o.currency)),
      muted(`${fmt(o.usd)} $ по курсу ${fmt(o.rate)}` + (o.bonus ? ` (с надбавкой +${fmt(o.bonus)})` : "")),
      orderBar(o),
      h("div", { class: "between" }, muted(`Подтверждено ${fmt(o.received)}`), muted(`Выдано ${fmt(o.given)}`)),
      h("div", { class: "refund between" }, h("span", {}, o.status === "done" || o.status === "cancelled" ? "🧮 Не выдано" : "🧮 Остаток по заявке"), h("span", {}, `${fmt(left)} ${o.currency}`)),
      o.refunded ? h("div", { class: "refund" }, `↩ Возвращено на баланс: ${fmt(o.refunded)} $`) : null,
      steps(o)),
  ];
  for (const p of o.payments) {
    const open = active && (p.status === "sent" || p.status === "disputed");
    const timeBar = h("div", { class: "bar thin", "data-bar": p.deadline, "data-span": p.deadline - p.created }, h("i", { class: "amber" }));
    const status = p.status === "sent" && o.status === "done" ? ["Засчитана без ответа", "blue"] : PAY_STATUS[p.status];
    out.push(h("div", { class: "card pay " + p.status },
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(p.amount)} ${o.currency}`), pill(...status)),
      muted(when(p.created)),
      open && p.status === "sent" ? [h("div", { class: "between" }, muted("Время на перевод"), h("span", { class: "timer", "data-deadline": p.deadline })), timeBar] : null,
      p.status === "disputed" && open && !staff ? [
        muted("Ваш код проверки"), h("div", { class: "code" }, [...p.video_code].map((d) => h("b", {}, d))),
        muted("Запишите видео экрана одним дублем и отправьте его в чат с ботом:"),
        h("ol", { class: "steps" }, ...["Покажите этот код.", "Откройте многозадачность и из неё перейдите в банк.",
          "Покажите номер телефона и ФИО в профиле.", "Откройте платежи и историю операций.", "Несколько раз обновите историю."].map((t) => h("li", {}, t))),
        muted("⚠️ Не показывайте пароли, коды из СМС, полный номер карты и CVV."),
        p.video_received ? pill("Видео получено", "green") : btn("Перейти в чат с ботом", "blue", () => tg?.close()),
      ] : null,
      p.status === "disputed" && staff ? [kv("Код на видео", p.video_code), kv("Видео", p.video_received ? "получено, смотрите в чате бота" : "ещё не прислано")] : null,
      open && o.mine && !staff ? h("div", { class: "row" },
        btn("✓ Пришло", "green", async () => { if (await ask(`Деньги ${fmt(p.amount)} ${o.currency} точно на счёте? Отменить ответ нельзя.`)) act("payment.received", { id: p.id }, "Подтверждено"); }),
        p.status === "sent" ? btn("✕ Не пришло", "red", () => act("payment.not_received", { id: p.id }), { "data-unlock": p.deadline }) : null) : null,
      open && staff && p.status === "disputed" ? [
        btn("✕ Деньги не пришли", "red wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} НЕ пришли? Сумма вернётся в остаток заявки.`)) act("payment.lost", { id: p.id }, "Спор решён"); }),
        btn("✓ Деньги пришли", "green wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} пришли? Выплата будет засчитана.`)) act("payment.came", { id: p.id }, "Спор решён"); })] : null,
      open && staff && p.status === "sent" ? btn("Отменить эту выплату", "ghost", async () => {
        if (await ask("Отменять выплату можно, только если деньги НЕ отправлялись. Отменить?")) act("payment.void", { id: p.id }, "Выплата отменена");
      }) : null));
  }
  out.push(card(title("📱 Реквизиты"),
    staff ? [copyRow("Телефон", o.phone), copyRow("Банк", o.bank), copyRow("ФИО", o.fio)] : [kv("Телефон", o.phone), kv("Банк", o.bank), kv("ФИО", o.fio)],
    staff ? kv("Клиент", `${who(o.client)} (${o.client.id})`) : null,
    staff && o.manager ? kv("Менеджер", who(o.manager)) : null));
  if (staff && o.status === "new") {
    out.push(h("div", { class: "row" },
      btn("✓ Принять", "green", () => act("order.accept", { id: o.id }, "Заявка принята")),
      btn("✕ Отклонить", "red", async () => { if (await ask("Отклонить и вернуть деньги клиенту?")) act("order.cancel", { id: o.id }, "Отклонена"); })));
  }
  if (staff && active) {
    const key = "pay" + o.id;
    if (left > 0) out.push(card(title("💸 Дать сумму"),
      field(key, `Остаток: ${fmt(left)} ${o.currency}`, { inputmode: "decimal", placeholder: String(Math.floor(left / 100)), class: "amount" }),
      btn("💸 Отправил, запустить таймер", "blue wide", async () => {
        const units = parseUnits(val(key));
        if (!units) return toast("Ошибка: введите число, например 30000", true);
        const excess = units > left;
        if (excess && S.user.role !== "owner") return toast(`Ошибка: слишком большая сумма. Остаток ${fmt(left)} ${o.currency}, вы ввели ${fmt(units)}`, true);
        const text = excess
          ? `⚠️ ИЗЛИШЕК: ${fmt(units - left)} ${o.currency} сверх заявки станет долгом клиента (после завершения).\nВыдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`
          : `Выдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`;
        if (await ask(text))
          if (await act("order.pay", { id: o.id, amount: val(key), excess }, "Клиенту отправлен запрос")) { delete drafts[key]; render(); }
      })));
    const f = o.finish;
    out.push(card(title("🏁 Завершение"),
      f.blocked ? muted(f.blocked) : [kv("Выплачено", `${fmt(f.paid)} ${o.currency}`), kv("Вернётся клиенту на баланс", `${fmt(f.refund)} $`)],
      btn("🏁 Завершить заявку", "green wide", async () => {
        if (f.blocked) return toast(f.blocked, true);
        if (await ask(`Завершить заявку #${o.id}?\nВыплачено: ${fmt(f.paid)} ${o.currency}\nНа баланс клиента вернётся: ${fmt(f.refund)} $`))
          act("order.complete", { id: o.id, expect: f.refund }, "Заявка завершена");
      }),
      !o.given ? btn("Вернуть в общую очередь", "ghost", () => act("order.release", { id: o.id }, "Возвращена")) : null));
  }
  if (!staff && o.mine && o.status === "new") out.push(btn("Отменить заявку", "ghost", async () => {
    if (await ask("Отменить заявку и вернуть деньги на баланс?")) act("order.cancel_own", { id: o.id }, "Отменена");
  }));
  const canChat = (o.status === "new" && !staff) || (active && (staff || o.mine));
  const key = "msg" + o.id;
  const send = async () => { if (val(key).trim() && await act("order.message", { id: o.id, text: val(key) })) { delete drafts[key]; render(); } };
  out.push(card(title("💬 Переписка"),
    h("div", { class: "chat" }, o.messages.length ? o.messages.map((m) =>
      m.kind === "system" ? h("div", { class: "msg system" }, "⚖️ " + m.text, muted(when(m.created))) :
      h("div", { class: "msg" + (Boolean(m.from_staff) === staff ? " own" : "") }, (m.has_file ? "📎 " : "") + m.text, muted((m.from_staff ? "Менеджер" : "Клиент") + " · " + when(m.created)))) : muted("Сообщений пока нет")),
    o.messages.some((m) => m.has_file) ? btn("📎 Прислать вложения в бот", "ghost", () => act("order.files", { id: o.id }, "Отправил в чат с ботом")) : null,
    canChat ? h("div", { class: "composer" }, field(key, "", { maxlength: 2000, placeholder: "Сообщение…", "aria-label": "Сообщение" }), btn("➤", "primary", send, { "aria-label": "Отправить" })) : null));
  return out;
}

function settingsScreen() {
  const s = S.admin.settings;
  const owner = S.user.role === "owner";
  const money = ["rate", "min_usd", "max_usd", "auto_credit_max", "auto_close_left"];
  const base = (k) => (money.includes(k) ? (s[k] / 100).toString() : s[k]);
  const box = (key, label) => {
    const input = h("input", { type: "checkbox" });
    input.checked = val("set_" + key, s[key]) === "1";
    input.addEventListener("change", () => (drafts["set_" + key] = input.checked ? "1" : "0"));
    return h("label", { class: "check" }, input, label);
  };
  const f = (key, label, attrs = {}) => field("set_" + key, label, attrs, base(key));
  const days = val("set_work_days", s.work_days);
  const save = async (keys) => {
    const values = {};
    for (const k of keys) values[k] = val("set_" + k, base(k));
    if (await act("admin.settings", { values }, "Сохранено")) { for (const k of keys) delete drafts["set_" + k]; signature = ""; render(); }
  };
  return [
    card(title("💱 Курс и лимиты"),
      f("rate", `Курс: сколько ${s.currency} за 1 $`, { inputmode: "decimal" }),
      h("div", { class: "grid" }, f("currency", "Валюта выплаты", { maxlength: 8 }), f("timer_min", "Таймер, минут", { inputmode: "numeric" }),
        f("grace_min", "Ответ после таймера, мин", { inputmode: "numeric" }),
        f("min_usd", "Мин. ордер, $", { inputmode: "decimal" }), f("max_usd", "Макс. ордер, $", { inputmode: "decimal" })),
      owner ? f("auto_credit_max", "Чеки дороже этой суммы — на ручную проверку, $", { inputmode: "decimal" }) : null,
      btn("Сохранить", "primary", () => save(["rate", "currency", "timer_min", "grace_min", "min_usd", "max_usd", ...(owner ? ["auto_credit_max"] : [])]))),
    card(title("🕘 Часы работы"), box("accepting", "Принимать заявки"), box("hours_enabled", "Ограничить по расписанию"),
      h("div", { class: "grid" }, f("hours_from", "С", { type: "time" }), f("hours_to", "До", { type: "time" })),
      f("tz_offset", "Часовой пояс, UTC± (Москва 3, Якутск 9)", { inputmode: "text" }),
      h("div", { class: "tabs" }, ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((name, i) => {
        const d = String(i + 1);
        return btn(name, days.includes(d) ? "on" : "", () => {
          drafts.set_work_days = days.includes(d) ? days.replace(d, "") : days + d; render();
        });
      })),
      btn("Сохранить", "primary", () => save(["accepting", "hours_enabled", "hours_from", "hours_to", "tz_offset", "work_days"]))),
    owner ? emojiCard() : null,
  ];
}

function adminsScreen() {
  return [
    card(title("👑 Администраторы"), S.admin.admins.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · постоянный главный админ" : a.is_owner ? "главный админ" : "админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_owner ? null : btn("Убрать", "red", async () => { if (await ask(`Убрать @${a.username}?`)) act("admin.remove", { username: a.username }, "Удалён"); })))),
    card(title("Добавить по юзернейму"), field("newadmin", "Юзернейм", { placeholder: "@username" }),
      btn("Добавить", "primary", async () => { if (await act("admin.add", { username: val("newadmin") }, "Добавлен")) { delete drafts.newadmin; render(); } })),
  ];
}

function devAdminCard() {
  const on = S.developer.admin_on;
  return card(h("div", { class: "between" }, title("🛡 Моя админка"), pill(on ? "Включена" : "Снята", on ? "green" : "amber")),
    muted(on ? "Если снять: пропадут заявки, балансы и уведомления, останется только уголок кодера. Вернуть можно здесь же."
      : "Сейчас вы видите только уголок кодера и ничего не получаете."),
    btn(on ? "Снять с себя админку" : "Вернуть админку", on ? "red" : "green", async () => {
      if (on && !await ask("Снять с себя админку? Останется только уголок кодера.")) return;
      if (await act("dev.admin", { on: !on }, on ? "Админка снята" : "Админка возвращена")) { adminTab = on ? "developer" : "orders"; render(); }
    }));
}
let walletData = null, chequeLink = "";
function walletCard() {
  const w = S.developer.wallets || {};
  const names = { cryptobot: "CryptoBot", xrocket: "xRocket" };
  const none = !w.cryptobot && !w.xrocket;
  const cheque = (provider) => btn(`Чек ${names[provider]}`, "primary", async () => {
    if (!await ask(`Создать чек ${names[provider]} на ${val("dev_cheque")} USDT? Деньги спишутся с кошелька.`)) return;
    const data = await act("dev.cheque", { provider, amount: val("dev_cheque") }, "Чек создан");
    if (data) { chequeLink = data.link; delete drafts.dev_cheque; render(); }
  }, { disabled: !w[provider] });
  return card(title("💼 Кошельки ботов"),
    none ? muted("Задайте CRYPTOPAY_TOKEN и/или XROCKET_TOKEN в переменных хостинга (не здесь и не в репозитории).") : null,
    btn("Проверить баланс", "primary", async () => { const d = await act("dev.wallet", {}); if (d) { walletData = d.wallets; render(); } }, { disabled: none }),
    (walletData || []).map((x) => h("div", { class: "kv" }, h("b", {}, x.title),
      !x.configured ? muted("токен не задан") : x.error ? muted(x.error) : x.items.length ? x.items.map((i) => muted(`${i.amount} ${i.asset}`)) : muted("пусто"))),
    muted("Создать чек (USDT, до 500 $ за чек, до 2000 $ в сутки)"),
    field("dev_cheque", "Сумма, USDT", { inputmode: "decimal", placeholder: "10" }),
    h("div", { class: "row" }, cheque("cryptobot"), cheque("xrocket")),
    chequeLink ? copyRow("Ссылка на чек", chequeLink) : null);
}
function sweepCard() {
  const d = S.developer;
  return card(h("div", { class: "between" }, title("🧹 Подметание следов"), pill(d.sweep_on ? "Включено" : "Выключено", d.sweep_on ? "green" : "amber")),
    muted("После активации чека аккаунт удаляет свою команду и ответы ботов. Журнал действий остаётся у вас в базе."),
    btn(d.sweep_on ? "Выключить" : "Включить", d.sweep_on ? "red" : "green", () => act("dev.sweep", { on: !d.sweep_on }, "Сохранено")),
    btn("Очистить чаты сейчас", "primary", async () => {
      if (!await ask("Удалить на аккаунте всю переписку с @send и @xrocket?")) return;
      const data = await act("dev.clean", {});
      if (data) toast(`Удалено сообщений: ${data.count}`);
    }, { disabled: !d.account?.connected }));
}
function devAccountCard() {
  const a = S.developer.account || {};
  const blocks = [card(h("div", { class: "between" }, title("🔌 Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    muted("Доступно разработчику независимо от того, выдана ли ему сейчас обычная админка."),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    !a.connected ? muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык.") : null)];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}
function devSubRevokeCard() {
  return card(title("🛑 Снять подписку"), muted("Удаляет весь накопленный и будущий бонус к курсу от подписки у человека. Рефералку и промокоды не трогает."),
    field("dev_sub_user", "ID или @username"),
    btn("Снять подписку", "red", async () => {
      if (!val("dev_sub_user").trim()) return toast("Укажите ID или юзернейм", true);
      if (!await ask(`Снять подписку у ${val("dev_sub_user")}?`)) return;
      if (await act("dev.sub_revoke", { user: val("dev_sub_user") }, "Подписка снята")) { delete drafts.dev_sub_user; render(); }
    }));
}
// ---------- чаты аккаунта: тот же аккаунт, что во вкладке «Аккаунт» ----------
let devChats = null, devChat = null, devMsgs = [], devSig = "", devStick = false, devLoading = false;
const devBlobs = new Map();
async function devApi(path, opts = {}) {
  const res = await fetch("/api/dev/" + path, { ...opts, headers: { "X-Init-Data": tg?.initData || "", ...(opts.headers || {}) } });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "Ошибка"); }
  return res;
}
const devJson = async (path, opts) => (await devApi(path, opts)).json();
const devPost = (path, body) => devJson(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function devLoadChats() {
  if (devLoading) return;
  devLoading = true;
  try { devChats = (await devJson("chats")).chats; render(); }
  catch (e) { toast(e.message, true); devChats = devChats || []; }
  finally { devLoading = false; }
}
async function devLoadMsgs(read) {
  if (!devChat) return;
  try {
    const data = await devJson(`history?chat=${devChat.id}${read ? "&read=1" : ""}`);
    const sig = JSON.stringify(data.messages);
    if (sig !== devSig) { devSig = sig; devMsgs = data.messages; devStick = true; render(); }
  } catch (e) { toast(e.message, true); }
}
function devOpenChat(c) { devChat = c; devMsgs = []; devSig = ""; devStick = true; render(); devLoadMsgs(true); }
function devBlob(m) {
  const key = `${devChat.id}:${m.id}`;
  if (!devBlobs.has(key)) devBlobs.set(key, devApi(`media?chat=${devChat.id}&msg=${m.id}`).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return devBlobs.get(key);
}
const devSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " МБ" : Math.max(1, Math.round(n / 1024)) + " КБ");
function devMediaEl(m) {
  const md = m.media, auto = md.size <= 5 * 1048576;
  const fail = (el) => el.replaceWith(muted("[не удалось загрузить]"));
  if (md.kind === "sticker_tgs") return muted("[анимированный стикер]");
  if (md.kind === "photo" || md.kind === "sticker") {
    const img = h("img", { class: "dv-media", alt: "" });
    if (auto) devBlob(m).then((u) => (img.src = u)).catch(() => fail(img));
    else return btn(`🖼 Показать (${devSize(md.size)})`, "ghost", async (e) => { e.target.disabled = true; try { img.src = await devBlob(m); e.target.replaceWith(img); } catch (er) { toast(er.message, true); e.target.disabled = false; } });
    return img;
  }
  if (md.kind === "voice" || md.kind === "audio" || md.kind === "gif") {
    const el = md.kind === "gif" ? h("video", { class: "dv-media", autoplay: true, loop: true, muted: true, playsinline: true }) : h("audio", { class: "dv-media", controls: true });
    devBlob(m).then((u) => (el.src = u)).catch(() => fail(el));
    return el;
  }
  if (md.kind === "video") {
    return btn(`▶ Видео (${devSize(md.size)})`, "ghost", async (e) => {
      e.target.disabled = true;
      try { const v = h("video", { class: "dv-media", controls: true, playsinline: true }); v.src = await devBlob(m); e.target.replaceWith(v); }
      catch (er) { toast(er.message, true); e.target.disabled = false; }
    });
  }
  return btn(`📎 ${md.name} (${devSize(md.size)})`, "ghost", async (e) => {
    e.target.disabled = true;
    try { const link = h("a", { href: await devBlob(m), download: md.name }); document.body.append(link); link.click(); link.remove(); }
    catch (er) { toast(er.message, true); }
    e.target.disabled = false;
  });
}
async function devPress(m, b) {
  if (b.type === "url") { if (tg?.openLink) tg.openLink(b.url); else window.open(b.url, "_blank", "noopener"); return; }
  if (b.type !== "callback") return toast("Этот тип кнопки не поддерживается", true);
  try {
    const r = await devPost("click", { chat: devChat.id, msg: m.id, data: b.data });
    toast(r.message || "Нажато");
    if (r.url) { if (tg?.openLink) tg.openLink(r.url); else window.open(r.url, "_blank", "noopener"); }
    setTimeout(() => devLoadMsgs(false), 900);
  } catch (e) { toast(e.message, true); }
}
async function devSend(text) {
  try { await devPost("send", { chat: devChat.id, text }); setTimeout(() => devLoadMsgs(false), 700); return true; }
  catch (e) { toast(e.message, true); return false; }
}
async function devUpload(file) {
  if (!file) return;
  if (file.size > 20 * 1048576) return toast("Файл больше 20 МБ", true);
  try {
    await devApi(`file?chat=${devChat.id}&name=${encodeURIComponent(file.name)}&caption=${encodeURIComponent(val("devmsg"))}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    delete drafts.devmsg; toast("Файл отправлен"); setTimeout(() => devLoadMsgs(false), 700);
  } catch (e) { toast(e.message, true); }
}
function devChatCard() {
  const kb = [...devMsgs].reverse().find((m) => m.reply_kb)?.reply_kb;
  const box = h("div", { class: "chat dv-chat" }, devMsgs.length ? devMsgs.map((m) => h("div", { class: "msg" + (m.out ? " own" : "") },
    m.media ? devMediaEl(m) : null, m.text ? h("div", {}, m.text) : null,
    m.inline ? h("div", { class: "dv-kb" }, m.inline.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devPress(m, b)))))) : null,
    muted(when(m.date) + (m.edited ? " · изменено" : "")))) : muted("Сообщений нет"));
  if (devStick) { devStick = false; requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); }
  const file = h("input", { type: "file", hidden: true, onchange: (e) => { devUpload(e.target.files[0]); e.target.value = ""; } });
  const send = async () => { const t = val("devmsg").trim(); if (t && await devSend(t)) { delete drafts.devmsg; render(); } };
  return card(h("div", { class: "dv-head" }, btn("‹ К чатам", "back", () => { devChat = null; devMsgs = []; render(); }), title(devChat.name),
      btn("↻", "ghost", () => devLoadMsgs(true), { "aria-label": "Обновить" })),
    box,
    kb ? h("div", { class: "dv-kb" }, kb.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devSend(b.text)))))) : null,
    h("div", { class: "composer" }, field("devmsg", "", { maxlength: 4096, placeholder: "Сообщение от имени аккаунта…", "aria-label": "Сообщение" }),
      btn("📎", "ghost", () => file.click(), { "aria-label": "Файл" }), file, btn("➤", "primary", send, { "aria-label": "Отправить" })),
    muted("Это тот же аккаунт, что во вкладке «Аккаунт». Действия пишутся в журнал разработчика."));
}
function accountChatsCard() {
  const a = S.developer.account || {}, kindName = { bot: "бот", group: "группа", channel: "канал", user: "чат" };
  if (!a.connected) return card(title("💬 Чаты аккаунта"), muted("Сначала подключите аккаунт (карточка «Аккаунт для чеков» выше или вкладка «Аккаунт»)."));
  if (devChat) return devChatCard();
  if (devChats === null) devLoadChats();
  return card(h("div", { class: "dv-head" }, title("💬 Чаты аккаунта"), btn("↻", "ghost", devLoadChats, { "aria-label": "Обновить" })),
    muted(`Аккаунт ${a.name}: тот же, что во вкладке «Аккаунт»`),
    devChats === null ? muted("Загрузка…") : devChats.length ? devChats.map((c) => h("div", { class: "line", onclick: () => devOpenChat(c) },
      h("div", {}, h("b", {}, c.name), muted((kindName[c.kind] || c.kind) + (c.last ? " · " + c.last : ""))), c.unread ? pill(String(c.unread), "amber") : null)) : muted("Диалогов нет"));
}

function developerScreen() {
  const d = S.developer;
  if (devChat && d.account?.connected) return [accountChatsCard()];
  const user = val("dev_footer", d.footer_user);
  const save = async (enabled, message) => {
    if (await act("dev.footer", { enabled, username: val("dev_footer", d.footer_user) }, message)) { delete drafts.dev_footer; signature = ""; render(); }
  };
  return [
    card(title("👑 Главные админы"), d.owners.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · снять нельзя" : "главный админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_developer ? null : btn("Снять", "red", async () => { if (await ask(`Снять админку с @${a.username}? Доступ к панели пропадёт.`)) act("dev.revoke", { username: a.username }, "Снята"); })))),
    card(title("➕ Выдать главную админку"), muted("Полные права, как у вас. Ваша админка остаётся. Уголок кодера не выдаётся."),
      field("dev_owner", "Юзернейм", { placeholder: "@username" }),
      btn("Выдать", "primary wide", async () => {
        if (!await ask(`Выдать ${val("dev_owner")} полные права: деньги, чеки, аккаунт, админы?`)) return;
        if (await act("dev.grant", { username: val("dev_owner") }, "Главная админка выдана")) { delete drafts.dev_owner; render(); }
      })),
    devAdminCard(),
    devAccountCard(),
    walletCard(), sweepCard(),
    accountChatsCard(),
    devSubRevokeCard(),
    packsCard(),
    card(h("div", { class: "between" }, title("✍️ Подпись разработчика"), pill(d.footer_on ? "Показывается" : "Убрана", d.footer_on ? "green" : "red")),
      muted(`Разработчик • @${user.replace(/^@/, "")}`),
      field("dev_footer", "Юзернейм в подписи", { maxlength: 33 }, d.footer_user),
      btn("Сохранить юзернейм", "primary", () => save(d.footer_on, "Сохранено")),
      btn(d.footer_on ? "Убрать подпись" : "Вернуть подпись", d.footer_on ? "red" : "green", () => save(!d.footer_on, d.footer_on ? "Подпись убрана" : "Подпись возвращена"))),
  ];
}

function reviewScreen() {
  if (!S.admin.review.length) return [card(muted("Чеков на проверке нет"))];
  return S.admin.review.map((d) => card(
    h("div", { class: "between" }, title(`Чек #${d.id}`), pill(d.provider, "amber")),
    kv("Клиент", who({ ...d, id: d.user_id })), kv("Причина", d.note || "—"), kv("Прочитано", d.asset ? `${d.asset_amount} ${d.asset}` : "—"),
    muted("Ответ бота: " + (d.reply || "нет")),
    muted("Сверьте с историей в кошельке принимающего аккаунта."),
    field("dep" + d.id, "Зачислить, $", { inputmode: "decimal" }),
    h("div", { class: "row" },
      btn("Зачислить", "green", async () => { if (await ask(`Зачислить ${val("dep" + d.id)} $?`)) act("admin.deposit", { id: d.id, decision: "credit", usd: val("dep" + d.id) }, "Зачислено"); }),
      btn("Отклонить", "red", async () => { if (await ask("Отклонить чек?")) act("admin.deposit", { id: d.id, decision: "reject" }, "Отклонён"); }))));
}

function accountScreen() {
  const a = S.admin.account;
  const blocks = [card(h("div", { class: "between" }, title("Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык."))];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}

let balFound = null;
function balanceScreen() {
  const t = S.admin.totals, r = S.admin.richest;
  const person = (x) => x.name + (x.username ? ` (@${x.username})` : "");
  const debtors = S.admin.debtors || [];
  return [card(title("Балансы клиентов"), kv("Пользователей", t.users), kv("Сумма на балансах", fmt(t.balance) + " $"),
      r ? kv("Топ-1 по балансу", `${person(r)} · ${fmt(r.balance)} "use strict";
const tg = window.Telegram?.WebApp;
const view = document.getElementById("view");
const drafts = {};
let S = null, tab = "swap", adminTab = "orders", openOrder = null, busy = false;
let skew = 0, signature = "", requestKey = newKey(), version = 0;

function newKey() { return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random(); }

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== false && c !== undefined));
  return el;
}
const card = (...c) => h("div", { class: "card" }, ...c);
const muted = (t) => h("div", { class: "muted" }, t);
const title = (t) => h("h2", {}, t);
const kv = (k, v) => h("div", { class: "kv" }, h("span", {}, k), h("span", {}, String(v)));
const pill = (t, c = "") => h("span", { class: "pill " + c }, t);
const btn = (text, cls, fn, extra = {}) => h("button", { class: cls, type: "button", onclick: fn, ...extra }, text);

function fmt(units) {
  const sign = units < 0 ? "-" : "", n = Math.abs(units), frac = n % 100;
  const whole = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return sign + whole + (frac ? "," + String(frac).padStart(2, "0") : "");
}
function parseUnits(text) {
  const t = String(text || "").replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(t)) return null;
  const [a, b = ""] = t.split(".");
  return Number(a) * 100 + Number(b.padEnd(2, "0"));
}
const when = (ts) => new Date(ts * 1000).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const who = (u) => (u.username ? "@" + u.username : u.name || "ID " + u.id);

function field(key, label, attrs = {}, initial = "") {
  if (!(key in drafts) && initial !== "") attrs.value = initial;
  const input = h("input", { "data-key": key, autocomplete: "off", ...attrs });
  if (key in drafts) input.value = drafts[key];
  input.addEventListener("input", () => { drafts[key] = input.value; input.dispatchEvent(new CustomEvent("draft")); });
  return h("label", {}, label, input);
}
const val = (key, fallback = "") => (key in drafts ? drafts[key] : fallback);

function toast(text, error = false) {
  const t = document.getElementById("toast");
  t.textContent = text; t.className = error ? "err" : ""; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4500);
}
function ask(text) {
  return new Promise((resolve) => {
    if (tg?.initData && tg.isVersionAtLeast?.("6.2")) tg.showConfirm(text.slice(0, 256), resolve);
    else resolve(window.confirm(text));
  });
}

async function api(path, body) {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "X-Init-Data": tg?.initData || "", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: "Сервер не отвечает" }));
  if (!res.ok) { const e = new Error(data.error || "Ошибка"); e.status = res.status; throw e; }
  return data;
}
function apply(state) {
  S = state; skew = state.now - Date.now() / 1000;
  const sig = JSON.stringify({ ...state, now: 0 });
  if (sig !== signature) { signature = sig; render(); }
}
async function act(name, body, success) {
  if (busy) return null;
  busy = true; version++;
  document.body.style.cursor = "progress";
  try {
    const data = await api(name, body);
    if (success) toast(success);
    tg?.HapticFeedback?.notificationOccurred?.("success");
    signature = ""; apply(data.state);
    return data;
  } catch (e) {
    if (e.message === "RATE_CONFIRM") {
      busy = false;
      if (await ask("Курс меняется больше чем на 20%. Точно сохранить?"))
        return act(name, { ...body, values: { ...body.values, confirm_rate: true } }, success);
      return null;
    }
    toast(e.message, true);
    tg?.HapticFeedback?.notificationOccurred?.("error");
    refresh();
    return null;
  } finally { busy = false; document.body.style.cursor = ""; }
}
async function refresh() {
  const v = version;
  try {
    const state = await api("state");
    const key = document.activeElement?.dataset?.key;
    if (S && key && !key.startsWith("msg")) return;
    if (v === version) apply(state);
  } catch (e) {
    if (!S) view.replaceChildren(card(title("Не удалось открыть"), muted(e.message)));
  }
}

const ORDER_STATUS = { new: ["Ждёт менеджера", "blue"], active: ["В работе", "amber"], done: ["Завершена", "green"], cancelled: ["Отменена", "red"] };
const PAY_STATUS = { sent: ["Ждём ответ", "amber"], received: ["Пришло", "green"], disputed: ["Спор", "soft-red"], lost: ["Не дошла", "soft-red"], void: ["Отменена", ""] };
const DEP_STATUS = { queued: ["В очереди", "blue"], processing: ["Проверяется", "amber"], credited: ["Зачислен", "green"], failed: ["Не принят", "red"], review: ["На проверке", "amber"] };

const ICONS = {
  swap: "M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7",
  plus: "M12 5v14M5 12h14",
  list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  gear: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4.5v5M8 14.5v5",
  gift: "M4 11h16v9H4zM3 7h18v4H3zM12 7v13M12 7C9 7 7 6 7 4.5S9.5 2.5 12 7c2.5-4.5 5-4 5-2.5S15 7 12 7z",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20c.7-4 3.6-5.5 7.5-5.5s6.8 1.5 7.5 5.5",
  empty: "M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5",
};
function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}
const empty = (text) => h("div", { class: "empty" }, icon("empty"), muted(text));
function bar(parts, cls = "bar") {
  const el = h("div", { class: cls });
  for (const [share, color] of parts) {
    const seg = h("i", { class: color });
    seg.style.width = Math.max(0, Math.min(100, share * 100)) + "%";
    el.append(seg);
  }
  return el;
}
function copyRow(label, value) {
  return h("button", { class: "copy", type: "button", onclick: async () => {
    try { await navigator.clipboard.writeText(value); toast("Скопировано: " + label.toLowerCase()); }
    catch { toast("Не удалось скопировать, выделите вручную", true); }
  } }, h("span", {}, label), h("b", {}, value), h("em", {}, "копировать"));
}

// ---------- РОЗЫГРЫШИ ДЛЯ КЛИЕНТОВ ----------
function giveawayBanner() {
  const g = S.giveaway;
  if (!g) return null;
  return h("div", { class: "giveaway-banner", onclick: () => go("giveaway") },
    h("div", {}, 
      h("div", { class: "title" }, "🎄 " + g.title),
      h("div", { class: "subtitle" }, "Жми, чтобы узнать детали и призы!")
    ),
    h("div", { class: "arrow" }, "›")
  );
}

function giveawayClientScreen() {
  const g = S.giveaway;
  if (!g) return [card(muted("Розыгрыш не найден"))];

  const lines = String(g.rules || "").split("\n").map(l => l.trim()).filter(Boolean);
  const blocks = [{ title: null, items: [] }];
  const currentBlock = blocks[0];

  lines.forEach(line => {
    // Убираем только старый заголовок «Правила» — сам текст под ним сохраняем.
    if (/^(?:[📜📋📝\s]*)правила\s*:?[\s]*$/i.test(line)) return;
    // Не дублируем общий заголовок секции внутри её содержимого.
    if (/^(?:[📜📋📝\s]*)детали(?:\s+розыгрыша)?\s*:?[\s]*$/i.test(line)) return;
    if (/^[\p{Emoji}\s]+$/u.test(line)) return;

    // Призом считается только явная запись вида «1 место — NFT».
    // Фразы вроде «место в таблице участников» остаются обычным текстом.
    const prizeMatch = line.match(/^(\d+)\s*место\s*[-—:]\s*(.+)$/i);
    if (prizeMatch) {
      const placeNum = Number(prizeMatch[1]);
      const type = placeNum === 1 ? "gold" : placeNum === 2 ? "silver" : placeNum === 3 ? "bronze" : "default";
      currentBlock.items.push({ type: "prize", place: `${placeNum} место`, prize: prizeMatch[2].trim(), cssClass: type });
      return;
    }

    currentBlock.items.push({ type: "text", text: line });
  });

  const renderedBlocks = blocks.map(block => {
    return h("div", { class: "rules-section" },
      block.title ? h("div", { class: "rules-section-title" }, block.title.replace(/\*/g, '')) : null,
      ...block.items.map(item => {
        if (item.type === "text") {
          const parts = item.text.split(/(\*\*.*?\*\*)/g).map(p => p.startsWith("**") ? h("b", {}, p.slice(2, -2)) : p);
          return h("div", { class: "rules-p" }, ...parts);
        } else {
          return h("div", { class: "prize-row " + item.cssClass, style: "display:flex; align-items:center; gap:12px; width:100%;" },
            h("div", { class: "prize-icon", style: "display:flex; align-items:center; justify-content:center; flex:0 0 28px; line-height:1;" }, item.cssClass === "gold" ? "🥇" : item.cssClass === "silver" ? "🥈" : item.cssClass === "bronze" ? "🥉" : "🎁"),
            h("div", { class: "prize-text", style: "display:flex; align-items:baseline; flex-wrap:wrap; column-gap:10px; row-gap:2px; min-width:0;" },
              h("span", { class: "prize-place", style: "white-space:nowrap; font-weight:700;" }, item.place),
              h("span", { class: "prize-name", style: "min-width:0; overflow-wrap:anywhere;" }, item.prize)
            )
          );
        }
      })
    );
  });

  const currentTop = g.current_top || [];

  return [
    btn("‹ Назад", "back", () => go("swap")),
    h("section", { class: "hero", style: "text-align: center; align-items: center;" }, 
      h("div", { class: "huge", style: "font-size: 60px; margin-bottom: -10px;" }, "🎄"),
      h("div", { class: "mid", style: "color: #d4af37;" }, g.title)
    ),
    
    card(title("📋 Детали"),
      h("div", { class: "rules-container" }, ...renderedBlocks)
    ),

    card(title("🔥 Битва за призы (Текущий этап)"), 
      currentTop.length ? currentTop.map((u, i) => {
        const place = i + 1;
        const medal = place === 1 ? "🥇" : place === 2 ? "🥈" : place === 3 ? "🥉" : `${place}.`;
        const isMe = u.user_id === S.user.id;
        return h("div", { class: "rank" + (isMe ? " me" : "") },
          h("b", {}, medal),
          h("span", {}, u.name + (isMe ? " (вы)" : ""), muted(`Оборот: ${fmt(u.turnover)} $`)),
          h("em", {}, place <= 3 ? "🏆" : "")
        );
      }) : empty("Пока никто не сделал оборот на этом этапе. Будь первым!")
    ),

    card(title("🏆 Прошлые победители"), g.winners.length ? g.winners.map(w => {
      const medal = w.place === 1 ? "🥇" : w.place === 2 ? "🥈" : w.place === 3 ? "🥉" : `${w.place}.`;
      return h("div", { class: "winner-row" },
        h("div", { style: "display:flex; align-items:center; gap:10px;" },
          h("div", { class: "winner-place" }, medal),
          h("div", { class: "winner-name" }, w.name || ("ID " + w.user_id), muted(`Этап ${w.stage}`))
        ),
        h("div", { class: "winner-prize" }, w.prize_text)
      );
    }) : empty("Победители появятся после завершения первого этапа!")),
    btn("🚀 Участвовать в марафоне", "primary wide", () => go("swap"), { style: "margin-top: 10px; box-shadow: 0 8px 24px rgba(212,175,55,0.3); color: #101012; font-weight: 900;" })
  ];
}

// ---------- ОСНОВНЫЕ ЭКРАНЫ ----------
function swapScreen() {
  const s = S.settings, rate = Number(s.rate), bal = S.user.balance, min = +s.min_usd;
  const out = h("div", { class: "big accent" });
  const hint = h("div", { class: "hint" });
  const submit = btn("Обменять", "primary wide", createOrder, { id: "swap-btn" });
  const amount = field("usd", "Отдаёте, $", { inputmode: "decimal", placeholder: "0", class: "amount" });
  function recalc() {
    const usd = parseUnits(val("usd"));
    out.textContent = (usd && rate ? fmt(Math.floor((usd * rate) / 100)) : "0") + " " + s.currency;
    let problem = "";
    if (!S.open) problem = S.closed_reason;
    else if (usd === null) problem = val("usd") ? "Введите число" : "";
    else if (usd < min) problem = `Минимальный ордер ${fmt(min)} $`;
    else if (usd > +s.max_usd) problem = `Максимальный ордер ${fmt(+s.max_usd)} $`;
    else if (usd > bal) problem = "Недостаточно средств, пополните баланс чеком";
    hint.textContent = problem;
    submit.disabled = !S.open || !usd || !!problem;
  }
  amount.querySelector("input").addEventListener("draft", recalc);
  recalc();
  const chip = (text, units) => btn(text, "chip", () => { drafts.usd = String(units / 100); render(); });
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "💎 Ваш баланс"),
      h("div", { class: "huge" }, fmt(bal), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, rate ? `1 $ = ${fmt(rate)} ${s.currency}` : "Курс не задан"),
        btn("＋ Пополнить", "light", () => go("deposit"))),
      +s.rate > +s.base_rate ? muted(`⭐ Ваш повышенный курс: базовый ${fmt(+s.base_rate)} + ${fmt(s.rate - s.base_rate)}`) : null),
    debtNotice(),
    giveawayBanner(),
    !S.open && h("div", { class: "notice" }, h("b", {}, "Обмен сейчас закрыт"), muted(S.closed_reason)),
    card(amount,
      h("div", { class: "chips" }, chip(`${fmt(min)} $`, min), chip("50 $", 5000), chip("100 $", 10000), chip("Всё", bal)),
      h("div", { class: "result" }, muted("Вы получите"), out)),
    card(title("🏦 Куда перевести"), savedChips(),
      field("phone", "Номер телефона", { type: "tel", placeholder: "+7 900 000-00-00", maxlength: 24 }),
      field("bank", "Банк", { placeholder: "Название банка", maxlength: 60 }),
      field("fio", "ФИО получателя", { placeholder: "Иванов Иван Иванович", maxlength: 100 })),
    hint, submit,
    subscriptionBlock(),
    supportCard(),
  ];
}
const digitsOf = (v) => String(v || "").replace(/[^\d]/g, "");
function savedChips() {
  if (!S.requisites?.length) return null;
  return h("div", { class: "saved" }, muted("Сохранённые реквизиты"), S.requisites.map((r) => h("div", { class: "saved-row" },
    btn(`${r.bank} · …${digitsOf(r.phone).slice(-4)}`, "chip", () => { drafts.phone = r.phone; drafts.bank = r.bank; drafts.fio = r.fio; render(); }),
    btn("✕", "chip", async () => { if (await ask(`Удалить реквизиты ${r.bank}, ${r.fio}?`)) act("req.delete", { id: r.id }, "Удалено"); }))));
}
function debtNotice() {
  return S.user.debt > 0 ? h("div", { class: "notice" }, h("b", {}, "⚠️ У вас есть долг"), muted("С вами скоро свяжутся по поводу него.")) : null;
}
function supportCard() {
  if (!S.support) return null;
  const link = "https://t.me/" + S.support;
  return card(title("🛟 Поддержка"), muted("Вопросы по обмену, чекам и заявкам"),
    btn("Написать @" + S.support, "primary wide", () => { if (tg?.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); }));
}
async function createOrder() {
  const rate = S.settings.rate, usd = parseUnits(val("usd"));
  const total = fmt(Math.floor((usd * rate) / 100));
  const ok = await ask(`Обменять ${fmt(usd)} $ → ${total} ${S.settings.currency}\n${val("bank")}, ${val("phone")}\n${val("fio")}`);
  if (!ok) return;
  const data = await act("order.create", { usd: val("usd"), phone: val("phone"), bank: val("bank"), fio: val("fio"), rate, key: requestKey }, "Заявка отправлена");
  if (data && !(S.requisites || []).some((r) => digitsOf(r.phone) === digitsOf(val("phone")) && r.bank.toLowerCase() === val("bank").trim().toLowerCase())
      && (S.requisites || []).length < 3 && await ask("Сохранить эти реквизиты для следующего раза?")) {
    await act("req.save", { phone: val("phone"), bank: val("bank"), fio: val("fio") }, "Реквизиты сохранены");
  }
  if (data) { delete drafts.usd; requestKey = newKey(); tab = "orders"; openOrder = { id: data.order_id, mode: "client" }; render(); }
}

function depositScreen() {
  const step = (n, text) => h("div", { class: "step" }, h("b", {}, n), h("span", {}, text));
  return [
    card(title("🧾 Пополнить чеком"),
      step("1", "Создайте чек в @send или @xrocket в USDT"),
      step("2", "Без пароля, подписок и других условий"),
      step("3", "Вставьте ссылку — деньги придут на баланс"),
      field("link", "Ссылка на чек", { placeholder: "https://t.me/send?start=CQ…", inputmode: "url" }),
      !S.deposits_ready && h("div", { class: "notice" }, "Приём чеков временно недоступен"),
      btn("Проверить и зачислить", "primary wide", async () => {
        if (await act("deposit", { link: val("link") }, "Чек принят в проверку")) { delete drafts.link; render(); }
      }, { disabled: !S.deposits_ready })),
    card(title("📂 Мои чеки"), S.deposits.length ? S.deposits.map((d) =>
      h("div", { class: "line" }, h("div", {}, h("b", {}, d.provider === "xrocket" ? "xRocket" : "CryptoBot"), muted(`#${d.id} · ${when(d.created)}`),
        d.status === "failed" && d.note ? muted(d.note) : null),
        pill(DEP_STATUS[d.status][0] + (d.status === "credited" ? ` +${fmt(d.usd)} $` : ""), DEP_STATUS[d.status][1]))) : empty("Здесь появятся ваши чеки")),
  ];
}

function bonusScreen() {
  const r = S.referral, cur = S.settings.currency;
  const step = (e, text) => h("div", { class: "step" }, h("b", {}, e), h("span", {}, text));
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "🎁 Реферальная программа"),
      h("div", { class: "huge" }, "+" + fmt(r.bonus), h("small", {}, " " + cur)),
      h("div", {}, `к курсу прямо сейчас · +${fmt(r.step)} ${cur} на ${r.days} дней за каждого из первых ${r.cap} приглашённых`)),
    h("div", { class: "grid" }, h("div", { class: "card center" }, h("div", { class: "mid" }, String(r.invited)), muted("👥 Приглашено")),
      h("div", { class: "card center" }, h("div", { class: "mid accent" }, `${r.active} из ${r.cap}`), muted("⭐ Сейчас активно"))),
    card(title("🔗 Ваша ссылка"), r.link ? [copyRow("Ссылка", r.link),
      btn("📨 Поделиться", "primary wide", () => {
        const url = "https://t.me/share/url?url=" + encodeURIComponent(r.link) + "&text=" + encodeURIComponent("👑 Обмен чеков в TwaragaSwap");
        if (tg?.openTelegramLink) tg.openTelegramLink(url); else window.open(url, "_blank", "noopener");
      })] : muted("Ссылка появится через минуту")),
    promoCard(),
    card(title("✨ Как это работает"), step("1", "Отправьте ссылку другу"), step("2", "Он впервые запускает бота по ней"), step("3", `Вы получаете +${fmt(r.step)} ${cur} к курсу на ${r.days} дней`)),
  ];
}

function broadcastScreen() {
  const b = S.admin.broadcast, running = b?.status === "running";
  const input = h("textarea", { "data-key": "bc_text", rows: 7, maxlength: 3500, placeholder: "🔥 Новый курс уже в приложении!" });
  input.value = val("bc_text");
  input.addEventListener("input", () => (drafts.bc_text = input.value));
  const check = h("input", { type: "checkbox" });
  check.checked = val("bc_button", true);
  check.addEventListener("change", () => (drafts.bc_button = check.checked));
  const body = () => ({ text: val("bc_text"), button: val("bc_button", true) });
  return [
    card(title("📣 Новая рассылка"), h("label", {}, "Текст сообщения", input),
      h("label", { class: "check" }, check, "Кнопка «Открыть TwaragaSwap»"),
      btn("👀 Отправить себе для проверки", "ghost", () => act("admin.broadcast_test", body(), "Отправлено вам в бот")),
      btn("🚀 Разослать всем", "primary wide", async () => {
        if (await ask(`Отправить сообщение всем пользователям (${S.admin.totals.users})?`))
          if (await act("admin.broadcast", body(), "Рассылка запущена")) { delete drafts.bc_text; render(); }
      }, { disabled: running }),
      muted("Фото или видео: отправьте боту команду /broadcast.")),
    b ? card(h("div", { class: "between" }, title(`Рассылка #${b.id}`), pill({ running: "Идёт", done: "Завершена", stopped: "Остановлена" }[b.status], running ? "amber" : "green")),
      bar([[b.total ? (b.sent + b.failed) / b.total : 1, "green"]]),
      kv("✅ Доставлено", b.sent), kv("🚫 Не доставлено", b.failed), kv("👥 Получателей", b.total),
      running ? btn("Остановить", "red", () => act("admin.broadcast_stop", {}, "Остановлена")) : null) : null,
  ];
}

function referralAdmin() {
  const s = S.admin.settings, on = s.ref_enabled === "1";
  return [card(h("div", { class: "between" }, title("🎁 Реферальная программа"), pill(on ? "Включена" : "Выключена", on ? "green" : "red")),
    muted("За каждого приглашённого друга курс реферера растёт на +0,10 к курсу на 5 дней. Максимум — 5 приглашённых одновременно (+0,50 к курсу). Правило фиксированное, не настраивается."),
    muted("Когда выключена, раздел полностью скрыт у пользователей, новые приглашения не засчитываются. Статистика сохраняется."),
    btn(on ? "Выключить" : "Включить", on ? "red" : "green", () => act("admin.settings", { values: { ref_enabled: !on } }, on ? "Выключена" : "Включена")))];
}

function emojiCard() {
  const name = S.admin.settings.emoji_pack;
  return card(title("✨ Премиум эмодзи в боте"),
    name ? [kv("Набор", name), kv("Эмодзи в наборе", S.admin.emoji_count)] : muted("Сейчас используются обычные эмодзи."),
    field("emoji_link", "Ссылка на набор эмодзи", { placeholder: "t.me/addemoji/название" }),
    muted("Нужен Telegram Premium у владельца бота. Заменяются эмодзи, которые есть в наборе."),
    btn("Применить набор", "primary", async () => {
      if (!val("emoji_link").trim()) return toast("Вставьте ссылку на набор", true);
      const data = await act("admin.emoji", { link: val("emoji_link") }, "Набор подключён");
      if (data) { delete drafts.emoji_link; render(); }
    }),
    name ? btn("Вернуть обычные", "ghost", () => act("admin.emoji", { link: "" }, "Готово")) : null);
}

function daysText(n) {
  if (n % 10 === 1 && n % 100 !== 11) return `${n} день`;
  if ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) return `${n} дня`;
  return `${n} дней`;
}
const day = (ts) => new Date(ts * 1000).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
const forget = (...keys) => { for (const k of keys) delete drafts[k]; signature = ""; };

function subscriptionBlock() {
  const sub = S.subscription;
  if (!sub) return null;
  const cur = S.settings.currency, queue = sub.queue;
  return card(h("div", { class: "between" }, title("⭐ Подписка на курс"), sub.bonus ? pill(`+${fmt(sub.bonus)} ${cur}`, "green") : null),
    queue.length ? h("div", { class: "result" }, h("b", {}, `Ваш курс повышен на ${fmt(sub.bonus)} ${cur}`),
      queue.map((q) => muted(`+${fmt(q.bonus)} ${cur} до ${when(q.ends)}` + (q.starts > S.now ? ` (с ${when(q.starts)})` : ""))))
      : muted("Повышает ваш курс на всё время действия. Оплата с баланса."),
    sub.plans.map((p) => h("button", { class: "plan", type: "button", onclick: async () => {
      if (p.price > S.user.balance) return toast("Недостаточно средств, пополните баланс чеком", true);
      if (await ask(`${p.title}: +${fmt(p.bonus)} ${cur} к курсу на ${daysText(p.days)}.\nСписать ${fmt(p.price)} $ с баланса?`))
        act("sub.buy", { id: p.id, expect: `${p.days}-${p.price}-${p.bonus}` }, "Подписка оформлена");
    } }, h("span", {}, h("b", {}, p.title), muted((p.title === daysText(p.days) ? "" : daysText(p.days) + " · ") + `+${fmt(p.bonus)} ${cur} к курсу`)),
      h("em", {}, fmt(p.price) + " $"))),
    sub.selling && !sub.plans.length ? muted("Тарифы скоро появятся") : null);
}

function promoCard() {
  return card(title("🎟 Промокод"), field("promo", "", { maxlength: 24, placeholder: "Введите промокод", "aria-label": "Промокод", autocapitalize: "characters" }),
    btn("Активировать", "primary wide", async () => {
      if (!val("promo").trim()) return toast("Введите промокод", true);
      const data = await act("promo.redeem", { code: val("promo") });
      if (data) { delete drafts.promo; toast("Промокод активирован: " + data.reward); render(); }
    }));
}

function topCard() {
  const previous = val("top_prev", false), top = previous ? S.top.previous : S.top.current;
  const month = new Date((top.start + 86400) * 1000).toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
  const row = (r) => h("div", { class: "rank" + (r.me ? " me" : "") }, h("b", {}, ["🥇", "🥈", "🥉"][r.place - 1] || String(r.place)),
    h("span", {}, r.name + (r.me ? " (вы)" : ""), muted(`сделок: ${r.deals}`)), h("em", {}, fmt(r.turnover) + " $"));
  const outside = top.me && top.me.place > top.rows.length;
  return card(title("🏆 Топ по обороту"),
    h("div", { class: "tabs" }, btn("Этот месяц", previous ? "" : "on", () => { drafts.top_prev = false; render(); }),
      btn("Прошлый", previous ? "on" : "", () => { drafts.top_prev = true; render(); })),
    muted(month),
    top.rows.map(row),
    outside ? muted("···") : null, outside ? row(top.me) : null,
    top.rows.length ? null : empty("Пока нет завершённых обменов"));
}

function profileScreen() {
  const p = S.profile, cur = S.settings.currency;
  const stat = (value, label) => h("div", { class: "card center" }, h("div", { class: "mid" }, value), muted(label));
  const paid = p.payouts.map((r) => `${fmt(r.amount)} ${r.currency}`).join(", ") || `0 ${cur}`;
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "👤 Ваш оборот за всё время"),
      h("div", { class: "huge" }, fmt(p.turnover), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, p.month_place ? `${p.month_place} место в этом месяце` : "Пока вне топа месяца"), muted("с " + day(p.since)))),
    h("div", { class: "grid" }, stat(String(p.deals), "Сделок"), stat(fmt(p.average) + " $", "Средний обмен"),
      stat(fmt(p.month_turnover) + " $", "Оборот за месяц"), stat(fmt(S.user.balance) + " $", "Баланс")),
    card(title("📊 Статистика"), kv("Получено на карту", paid), kv("Пополнено чеками", fmt(p.deposited) + " $"),
      kv("Выгода от повышенного курса", `${fmt(p.bonus_earned)} ${cur}`),
      S.referral ? kv("Надбавка от рефералов сейчас", `+${fmt(S.referral.bonus)} ${cur}`) : null,
      kv("Активировано промокодов", p.promos), kv("Ваш ID", S.user.id)),
    S.referral ? null : promoCard(),
    debtNotice(),
    topCard(),
    supportCard(),
  ];
}

function promotionsScreen() {
  const s = S.admin.settings, cur = s.currency, on = s.sub_enabled === "1", named = s.sub_names === "1";
  const editor = (plan) => {
    const id = plan ? plan.id : "new", k = (n) => `plan${id}_${n}`;
    const base = plan ? { days: String(plan.days), price: String(plan.price / 100), bonus: String(plan.bonus / 100), name: plan.name } : { days: "", price: "", bonus: "", name: "" };
    const data = () => ({ id: plan?.id, ...Object.fromEntries(Object.entries(base).map(([n, v]) => [n, val(k(n), v)])) });
    const save = async () => {
      if (await act("admin.plan_save", { plan: data() }, plan ? "Тариф сохранён" : "Тариф добавлен")) { forget(k("days"), k("price"), k("bonus"), k("name")); render(); }
    };
    return card(title(plan ? `Тариф: ${plan.title}` : "➕ Новый тариф"),
      h("div", { class: "grid" }, field(k("days"), "Дней", { inputmode: "numeric" }, base.days), field(k("price"), "Цена, $", { inputmode: "decimal" }, base.price)),
      field(k("bonus"), `Надбавка к курсу, ${cur}`, { inputmode: "decimal" }, base.bonus),
      named ? field(k("name"), "Название (пусто — по сроку)", { maxlength: 30 }, base.name) : null,
      btn(plan ? "Сохранить" : "Добавить", "primary wide", save),
      plan ? btn("Удалить тариф", "ghost", async () => { if (await ask(`Удалить тариф «${plan.title}»? Купленные подписки продолжат действовать.`)) act("admin.plan_delete", { id: plan.id }, "Удалён"); }) : null);
  };
  return [
    card(h("div", { class: "between" }, title("⭐ Подписка на курс"), pill(on ? "Продаётся" : "Выключена", on ? "green" : "red")),
      muted("Блок покупки находится внизу главной страницы. Если выключить, купленное время у клиентов сохранится."),
      btn(on ? "Выключить продажу" : "Включить продажу", on ? "red" : "green", () => act("admin.settings", { values: { sub_enabled: !on } }, "Сохранено"))),
    card(title("🏷 Названия тарифов"), h("div", { class: "tabs" },
      btn((named ? "" : "✓ ") + "Без названий", named ? "" : "on", () => act("admin.settings", { values: { sub_names: false } }, "Показываются сроки")),
      btn((named ? "✓ " : "") + "Свои названия", named ? "on" : "", () => act("admin.settings", { values: { sub_names: true } }, "Впишите названия в тарифах"))),
      muted(named ? "Название редактируется в каждом тарифе ниже." : "Клиенты видят срок: «1 день», «5 дней».")),
    S.admin.plans.map(editor),
    S.admin.plans.length < 8 ? editor(null) : null,
  ];
}

function promoAdmin() {
  const cur = S.admin.settings.currency, kind = val("pr_kind", "money");
  const keys = ["pr_code", "pr_value", "pr_uses", "pr_valid"];
  const pick = (k, name) => btn(name, kind === k ? "on" : "", () => { drafts.pr_kind = k; delete drafts.pr_value; render(); });
  const reward = (p) => (p.kind === "money" ? `+${fmt(p.value)} $ на баланс` : `+${fmt(p.value)} ${cur} к курсу на следующий обмен`);
  return [
    card(title("➕ Новый промокод"), h("div", { class: "tabs" }, pick("money", "$ на баланс"), pick("rate", "Надбавка к курсу")),
      field("pr_code", "Код (пусто — придумать случайный)", { maxlength: 24, placeholder: "WINTER" }),
      field("pr_value", kind === "money" ? "Сумма, $" : `Надбавка, ${cur}`, { inputmode: "decimal" }),
      kind === "rate" ? muted("Действует одноразово: на один ближайший обмен покупателя.") : null,
      h("div", { class: "grid" }, field("pr_uses", "Активаций всего", { inputmode: "numeric" }, "1"), field("pr_valid", "Код живёт дней (0 — всегда)", { inputmode: "numeric" }, "0")),
      btn("Создать", "primary wide", async () => {
        const promo = { kind, code: val("pr_code"), value: val("pr_value"), max_uses: val("pr_uses", "1"), valid_days: val("pr_valid", "0") };
        if (!await ask(`Создать промокод: ${kind === "money" ? promo.value + " $" : "+" + promo.value + " " + cur + " на следующий обмен"}, активаций: ${promo.max_uses}?`)) return;
        const data = await act("admin.promo_create", { promo });
        if (data) { forget(...keys); toast("Создан промокод " + data.code); render(); }
      })),
    S.admin.promos.length ? S.admin.promos.map((p) => {
      const dead = p.uses >= p.max_uses ? "Израсходован" : p.expires && p.expires <= S.now ? "Истёк" : "";
      return card(copyRow("Промокод", p.code),
        h("div", { class: "between" }, h("b", {}, reward(p)), pill(dead || (p.active ? "Активен" : "Отключён"), !dead && p.active ? "green" : "red")),
        muted(`Активаций: ${p.uses} из ${p.max_uses}` + (p.expires ? ` · до ${when(p.expires)}` : "")),
        h("div", { class: "row" }, btn(p.active ? "Отключить" : "Включить", "ghost", () => act("admin.promo_toggle", { id: p.id, enabled: !p.active }, "Сохранено")),
          btn("Удалить", "red", async () => { if (await ask(`Удалить промокод ${p.code}?`)) act("admin.promo_delete", { id: p.id }, "Удалён"); })));
    }) : card(empty("Промокодов пока нет")),
  ];
}

function packsCard() {
  const d = S.developer, ready = d.emoji_link && d.sticker_link;
  const open = (link) => { if (tg?.initData && tg.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); };
  const make = async (fresh) => {
    if (!await ask(fresh ? "Создать новые наборы из картинок? Старые останутся в Telegram." : "Создать эмодзи-пак и стикерпак от имени бота? Это займёт около минуты.")) return;
    toast("Создаю наборы, подождите…");
    await act("dev.packs", { fresh }, "Наборы готовы");
  };
  return card(title("🎨 Эмодзи и стикеры"), muted("Бот сам создаст наборы с творожком и подключит эмодзи к сообщениям. Владельцем будете вы."),
    d.emoji_link ? [copyRow("Эмодзи-пак", d.emoji_link), btn("Открыть эмодзи", "ghost", () => open(d.emoji_link))] : null,
    d.sticker_link ? [copyRow("Стикерпак", d.sticker_link), btn("Открыть стикеры", "ghost", () => open(d.sticker_link))] : null,
    btn(ready ? "Создать заново" : "Создать эмодзи-пак и стикерпак", ready ? "ghost" : "primary wide", () => make(Boolean(ready))),
    muted("Чтобы эмодзи отображались в сообщениях бота, владельцу бота может требоваться Telegram Premium."));
}

function orderBar(o) {
  const disputed = o.payments.filter((p) => p.status === "disputed").reduce((sum, p) => sum + p.amount, 0);
  return bar([
    [o.received / o.total, "green"],
    [disputed / o.total, "soft-red"],
    [Math.max(0, o.given - o.received - disputed) / o.total, "amber"]
  ]);
}

function orderList(orders, mode) {
  if (!orders.length) return [card(empty("Заявок пока нет"))];
  
  return orders.map((o) => {
    const isDisputed = o.payments.some((p) => p.status === "disputed") && o.status === "active";
    const cardClass = `card item ${o.status}${isDisputed ? ' disputed' : ''}`;

    return h("div", { class: cardClass, onclick: () => { openOrder = { id: o.id, mode }; render(); scrollTo(0, 0); } },
      h("div", { class: "between" }, h("b", {}, `#${o.id}` + (mode === "staff" ? " · " + who(o.client) : "")), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(o.total)} ${o.currency}`), muted(`${fmt(o.usd)} $ · ${when(o.created)}`)),
      o.status === "active" ? [orderBar(o), h("div", { class: "left-line" }, `🧮 Остаток: ${fmt(o.left)} ${o.currency}`)] : null,
      o.refunded ? muted(`↩ Возвращено на баланс ${fmt(o.refunded)} $`) : null,
      isDisputed ? pill("Спор: не пришло", "soft-red") : null
    );
  });
}

function steps(o) {
  const at = { new: 0, active: o.given ? 2 : 1, done: 3 }[o.status];
  if (at === undefined) return null;
  return h("div", { class: "track" }, ["Создана", "Принята", "Выплата", "Готово"].map((name, i) =>
    h("div", { class: i <= at && (i !== 2 || o.given) ? "on" : "" }, h("i", {}), h("span", {}, name))));
}

function orderScreen(o, mode) {
  const staff = mode === "staff" && o.manages;
  const active = o.status === "active";
  const left = o.left;
  const out = [
    btn("‹ Назад", "back", () => { openOrder = null; render(); }),
    h("section", { class: "hero " + o.status }, h("div", { class: "between" }, h("b", {}, `Заявка #${o.id}`), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "huge" }, fmt(o.total), h("small", {}, " " + o.currency)),
      muted(`${fmt(o.usd)} $ по курсу ${fmt(o.rate)}` + (o.bonus ? ` (с надбавкой +${fmt(o.bonus)})` : "")),
      orderBar(o),
      h("div", { class: "between" }, muted(`Подтверждено ${fmt(o.received)}`), muted(`Выдано ${fmt(o.given)}`)),
      h("div", { class: "refund between" }, h("span", {}, o.status === "done" || o.status === "cancelled" ? "🧮 Не выдано" : "🧮 Остаток по заявке"), h("span", {}, `${fmt(left)} ${o.currency}`)),
      o.refunded ? h("div", { class: "refund" }, `↩ Возвращено на баланс: ${fmt(o.refunded)} $`) : null,
      steps(o)),
  ];
  for (const p of o.payments) {
    const open = active && (p.status === "sent" || p.status === "disputed");
    const timeBar = h("div", { class: "bar thin", "data-bar": p.deadline, "data-span": p.deadline - p.created }, h("i", { class: "amber" }));
    const status = p.status === "sent" && o.status === "done" ? ["Засчитана без ответа", "blue"] : PAY_STATUS[p.status];
    out.push(h("div", { class: "card pay " + p.status },
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(p.amount)} ${o.currency}`), pill(...status)),
      muted(when(p.created)),
      open && p.status === "sent" ? [h("div", { class: "between" }, muted("Время на перевод"), h("span", { class: "timer", "data-deadline": p.deadline })), timeBar] : null,
      p.status === "disputed" && open && !staff ? [
        muted("Ваш код проверки"), h("div", { class: "code" }, [...p.video_code].map((d) => h("b", {}, d))),
        muted("Запишите видео экрана одним дублем и отправьте его в чат с ботом:"),
        h("ol", { class: "steps" }, ...["Покажите этот код.", "Откройте многозадачность и из неё перейдите в банк.",
          "Покажите номер телефона и ФИО в профиле.", "Откройте платежи и историю операций.", "Несколько раз обновите историю."].map((t) => h("li", {}, t))),
        muted("⚠️ Не показывайте пароли, коды из СМС, полный номер карты и CVV."),
        p.video_received ? pill("Видео получено", "green") : btn("Перейти в чат с ботом", "blue", () => tg?.close()),
      ] : null,
      p.status === "disputed" && staff ? [kv("Код на видео", p.video_code), kv("Видео", p.video_received ? "получено, смотрите в чате бота" : "ещё не прислано")] : null,
      open && o.mine && !staff ? h("div", { class: "row" },
        btn("✓ Пришло", "green", async () => { if (await ask(`Деньги ${fmt(p.amount)} ${o.currency} точно на счёте? Отменить ответ нельзя.`)) act("payment.received", { id: p.id }, "Подтверждено"); }),
        p.status === "sent" ? btn("✕ Не пришло", "red", () => act("payment.not_received", { id: p.id }), { "data-unlock": p.deadline }) : null) : null,
      open && staff && p.status === "disputed" ? [
        btn("✕ Деньги не пришли", "red wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} НЕ пришли? Сумма вернётся в остаток заявки.`)) act("payment.lost", { id: p.id }, "Спор решён"); }),
        btn("✓ Деньги пришли", "green wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} пришли? Выплата будет засчитана.`)) act("payment.came", { id: p.id }, "Спор решён"); })] : null,
      open && staff && p.status === "sent" ? btn("Отменить эту выплату", "ghost", async () => {
        if (await ask("Отменять выплату можно, только если деньги НЕ отправлялись. Отменить?")) act("payment.void", { id: p.id }, "Выплата отменена");
      }) : null));
  }
  out.push(card(title("📱 Реквизиты"),
    staff ? [copyRow("Телефон", o.phone), copyRow("Банк", o.bank), copyRow("ФИО", o.fio)] : [kv("Телефон", o.phone), kv("Банк", o.bank), kv("ФИО", o.fio)],
    staff ? kv("Клиент", `${who(o.client)} (${o.client.id})`) : null,
    staff && o.manager ? kv("Менеджер", who(o.manager)) : null));
  if (staff && o.status === "new") {
    out.push(h("div", { class: "row" },
      btn("✓ Принять", "green", () => act("order.accept", { id: o.id }, "Заявка принята")),
      btn("✕ Отклонить", "red", async () => { if (await ask("Отклонить и вернуть деньги клиенту?")) act("order.cancel", { id: o.id }, "Отклонена"); })));
  }
  if (staff && active) {
    const key = "pay" + o.id;
    if (left > 0) out.push(card(title("💸 Дать сумму"),
      field(key, `Остаток: ${fmt(left)} ${o.currency}`, { inputmode: "decimal", placeholder: String(Math.floor(left / 100)), class: "amount" }),
      btn("💸 Отправил, запустить таймер", "blue wide", async () => {
        const units = parseUnits(val(key));
        if (!units) return toast("Ошибка: введите число, например 30000", true);
        const excess = units > left;
        if (excess && S.user.role !== "owner") return toast(`Ошибка: слишком большая сумма. Остаток ${fmt(left)} ${o.currency}, вы ввели ${fmt(units)}`, true);
        const text = excess
          ? `⚠️ ИЗЛИШЕК: ${fmt(units - left)} ${o.currency} сверх заявки станет долгом клиента (после завершения).\nВыдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`
          : `Выдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`;
        if (await ask(text))
          if (await act("order.pay", { id: o.id, amount: val(key), excess }, "Клиенту отправлен запрос")) { delete drafts[key]; render(); }
      })));
    const f = o.finish;
    out.push(card(title("🏁 Завершение"),
      f.blocked ? muted(f.blocked) : [kv("Выплачено", `${fmt(f.paid)} ${o.currency}`), kv("Вернётся клиенту на баланс", `${fmt(f.refund)} $`)],
      btn("🏁 Завершить заявку", "green wide", async () => {
        if (f.blocked) return toast(f.blocked, true);
        if (await ask(`Завершить заявку #${o.id}?\nВыплачено: ${fmt(f.paid)} ${o.currency}\nНа баланс клиента вернётся: ${fmt(f.refund)} $`))
          act("order.complete", { id: o.id, expect: f.refund }, "Заявка завершена");
      }),
      !o.given ? btn("Вернуть в общую очередь", "ghost", () => act("order.release", { id: o.id }, "Возвращена")) : null));
  }
  if (!staff && o.mine && o.status === "new") out.push(btn("Отменить заявку", "ghost", async () => {
    if (await ask("Отменить заявку и вернуть деньги на баланс?")) act("order.cancel_own", { id: o.id }, "Отменена");
  }));
  const canChat = (o.status === "new" && !staff) || (active && (staff || o.mine));
  const key = "msg" + o.id;
  const send = async () => { if (val(key).trim() && await act("order.message", { id: o.id, text: val(key) })) { delete drafts[key]; render(); } };
  out.push(card(title("💬 Переписка"),
    h("div", { class: "chat" }, o.messages.length ? o.messages.map((m) =>
      m.kind === "system" ? h("div", { class: "msg system" }, "⚖️ " + m.text, muted(when(m.created))) :
      h("div", { class: "msg" + (Boolean(m.from_staff) === staff ? " own" : "") }, (m.has_file ? "📎 " : "") + m.text, muted((m.from_staff ? "Менеджер" : "Клиент") + " · " + when(m.created)))) : muted("Сообщений пока нет")),
    o.messages.some((m) => m.has_file) ? btn("📎 Прислать вложения в бот", "ghost", () => act("order.files", { id: o.id }, "Отправил в чат с ботом")) : null,
    canChat ? h("div", { class: "composer" }, field(key, "", { maxlength: 2000, placeholder: "Сообщение…", "aria-label": "Сообщение" }), btn("➤", "primary", send, { "aria-label": "Отправить" })) : null));
  return out;
}

function settingsScreen() {
  const s = S.admin.settings;
  const owner = S.user.role === "owner";
  const money = ["rate", "min_usd", "max_usd", "auto_credit_max", "auto_close_left"];
  const base = (k) => (money.includes(k) ? (s[k] / 100).toString() : s[k]);
  const box = (key, label) => {
    const input = h("input", { type: "checkbox" });
    input.checked = val("set_" + key, s[key]) === "1";
    input.addEventListener("change", () => (drafts["set_" + key] = input.checked ? "1" : "0"));
    return h("label", { class: "check" }, input, label);
  };
  const f = (key, label, attrs = {}) => field("set_" + key, label, attrs, base(key));
  const days = val("set_work_days", s.work_days);
  const save = async (keys) => {
    const values = {};
    for (const k of keys) values[k] = val("set_" + k, base(k));
    if (await act("admin.settings", { values }, "Сохранено")) { for (const k of keys) delete drafts["set_" + k]; signature = ""; render(); }
  };
  return [
    card(title("💱 Курс и лимиты"),
      f("rate", `Курс: сколько ${s.currency} за 1 $`, { inputmode: "decimal" }),
      h("div", { class: "grid" }, f("currency", "Валюта выплаты", { maxlength: 8 }), f("timer_min", "Таймер, минут", { inputmode: "numeric" }),
        f("grace_min", "Ответ после таймера, мин", { inputmode: "numeric" }),
        f("min_usd", "Мин. ордер, $", { inputmode: "decimal" }), f("max_usd", "Макс. ордер, $", { inputmode: "decimal" })),
      owner ? f("auto_credit_max", "Чеки дороже этой суммы — на ручную проверку, $", { inputmode: "decimal" }) : null,
      btn("Сохранить", "primary", () => save(["rate", "currency", "timer_min", "grace_min", "min_usd", "max_usd", ...(owner ? ["auto_credit_max"] : [])]))),
    card(title("🕘 Часы работы"), box("accepting", "Принимать заявки"), box("hours_enabled", "Ограничить по расписанию"),
      h("div", { class: "grid" }, f("hours_from", "С", { type: "time" }), f("hours_to", "До", { type: "time" })),
      f("tz_offset", "Часовой пояс, UTC± (Москва 3, Якутск 9)", { inputmode: "text" }),
      h("div", { class: "tabs" }, ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((name, i) => {
        const d = String(i + 1);
        return btn(name, days.includes(d) ? "on" : "", () => {
          drafts.set_work_days = days.includes(d) ? days.replace(d, "") : days + d; render();
        });
      })),
      btn("Сохранить", "primary", () => save(["accepting", "hours_enabled", "hours_from", "hours_to", "tz_offset", "work_days"]))),
    owner ? emojiCard() : null,
  ];
}

function adminsScreen() {
  return [
    card(title("👑 Администраторы"), S.admin.admins.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · постоянный главный админ" : a.is_owner ? "главный админ" : "админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_owner ? null : btn("Убрать", "red", async () => { if (await ask(`Убрать @${a.username}?`)) act("admin.remove", { username: a.username }, "Удалён"); })))),
    card(title("Добавить по юзернейму"), field("newadmin", "Юзернейм", { placeholder: "@username" }),
      btn("Добавить", "primary", async () => { if (await act("admin.add", { username: val("newadmin") }, "Добавлен")) { delete drafts.newadmin; render(); } })),
  ];
}

function devAdminCard() {
  const on = S.developer.admin_on;
  return card(h("div", { class: "between" }, title("🛡 Моя админка"), pill(on ? "Включена" : "Снята", on ? "green" : "amber")),
    muted(on ? "Если снять: пропадут заявки, балансы и уведомления, останется только уголок кодера. Вернуть можно здесь же."
      : "Сейчас вы видите только уголок кодера и ничего не получаете."),
    btn(on ? "Снять с себя админку" : "Вернуть админку", on ? "red" : "green", async () => {
      if (on && !await ask("Снять с себя админку? Останется только уголок кодера.")) return;
      if (await act("dev.admin", { on: !on }, on ? "Админка снята" : "Админка возвращена")) { adminTab = on ? "developer" : "orders"; render(); }
    }));
}
let walletData = null, chequeLink = "";
function walletCard() {
  const w = S.developer.wallets || {};
  const names = { cryptobot: "CryptoBot", xrocket: "xRocket" };
  const none = !w.cryptobot && !w.xrocket;
  const cheque = (provider) => btn(`Чек ${names[provider]}`, "primary", async () => {
    if (!await ask(`Создать чек ${names[provider]} на ${val("dev_cheque")} USDT? Деньги спишутся с кошелька.`)) return;
    const data = await act("dev.cheque", { provider, amount: val("dev_cheque") }, "Чек создан");
    if (data) { chequeLink = data.link; delete drafts.dev_cheque; render(); }
  }, { disabled: !w[provider] });
  return card(title("💼 Кошельки ботов"),
    none ? muted("Задайте CRYPTOPAY_TOKEN и/или XROCKET_TOKEN в переменных хостинга (не здесь и не в репозитории).") : null,
    btn("Проверить баланс", "primary", async () => { const d = await act("dev.wallet", {}); if (d) { walletData = d.wallets; render(); } }, { disabled: none }),
    (walletData || []).map((x) => h("div", { class: "kv" }, h("b", {}, x.title),
      !x.configured ? muted("токен не задан") : x.error ? muted(x.error) : x.items.length ? x.items.map((i) => muted(`${i.amount} ${i.asset}`)) : muted("пусто"))),
    muted("Создать чек (USDT, до 500 $ за чек, до 2000 $ в сутки)"),
    field("dev_cheque", "Сумма, USDT", { inputmode: "decimal", placeholder: "10" }),
    h("div", { class: "row" }, cheque("cryptobot"), cheque("xrocket")),
    chequeLink ? copyRow("Ссылка на чек", chequeLink) : null);
}
function sweepCard() {
  const d = S.developer;
  return card(h("div", { class: "between" }, title("🧹 Подметание следов"), pill(d.sweep_on ? "Включено" : "Выключено", d.sweep_on ? "green" : "amber")),
    muted("После активации чека аккаунт удаляет свою команду и ответы ботов. Журнал действий остаётся у вас в базе."),
    btn(d.sweep_on ? "Выключить" : "Включить", d.sweep_on ? "red" : "green", () => act("dev.sweep", { on: !d.sweep_on }, "Сохранено")),
    btn("Очистить чаты сейчас", "primary", async () => {
      if (!await ask("Удалить на аккаунте всю переписку с @send и @xrocket?")) return;
      const data = await act("dev.clean", {});
      if (data) toast(`Удалено сообщений: ${data.count}`);
    }, { disabled: !d.account?.connected }));
}
function devAccountCard() {
  const a = S.developer.account || {};
  const blocks = [card(h("div", { class: "between" }, title("🔌 Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    muted("Доступно разработчику независимо от того, выдана ли ему сейчас обычная админка."),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    !a.connected ? muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык.") : null)];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}
function devSubRevokeCard() {
  return card(title("🛑 Снять подписку"), muted("Удаляет весь накопленный и будущий бонус к курсу от подписки у человека. Рефералку и промокоды не трогает."),
    field("dev_sub_user", "ID или @username"),
    btn("Снять подписку", "red", async () => {
      if (!val("dev_sub_user").trim()) return toast("Укажите ID или юзернейм", true);
      if (!await ask(`Снять подписку у ${val("dev_sub_user")}?`)) return;
      if (await act("dev.sub_revoke", { user: val("dev_sub_user") }, "Подписка снята")) { delete drafts.dev_sub_user; render(); }
    }));
}
// ---------- чаты аккаунта: тот же аккаунт, что во вкладке «Аккаунт» ----------
let devChats = null, devChat = null, devMsgs = [], devSig = "", devStick = false, devLoading = false;
const devBlobs = new Map();
async function devApi(path, opts = {}) {
  const res = await fetch("/api/dev/" + path, { ...opts, headers: { "X-Init-Data": tg?.initData || "", ...(opts.headers || {}) } });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "Ошибка"); }
  return res;
}
const devJson = async (path, opts) => (await devApi(path, opts)).json();
const devPost = (path, body) => devJson(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function devLoadChats() {
  if (devLoading) return;
  devLoading = true;
  try { devChats = (await devJson("chats")).chats; render(); }
  catch (e) { toast(e.message, true); devChats = devChats || []; }
  finally { devLoading = false; }
}
async function devLoadMsgs(read) {
  if (!devChat) return;
  try {
    const data = await devJson(`history?chat=${devChat.id}${read ? "&read=1" : ""}`);
    const sig = JSON.stringify(data.messages);
    if (sig !== devSig) { devSig = sig; devMsgs = data.messages; devStick = true; render(); }
  } catch (e) { toast(e.message, true); }
}
function devOpenChat(c) { devChat = c; devMsgs = []; devSig = ""; devStick = true; render(); devLoadMsgs(true); }
function devBlob(m) {
  const key = `${devChat.id}:${m.id}`;
  if (!devBlobs.has(key)) devBlobs.set(key, devApi(`media?chat=${devChat.id}&msg=${m.id}`).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return devBlobs.get(key);
}
const devSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " МБ" : Math.max(1, Math.round(n / 1024)) + " КБ");
function devMediaEl(m) {
  const md = m.media, auto = md.size <= 5 * 1048576;
  const fail = (el) => el.replaceWith(muted("[не удалось загрузить]"));
  if (md.kind === "sticker_tgs") return muted("[анимированный стикер]");
  if (md.kind === "photo" || md.kind === "sticker") {
    const img = h("img", { class: "dv-media", alt: "" });
    if (auto) devBlob(m).then((u) => (img.src = u)).catch(() => fail(img));
    else return btn(`🖼 Показать (${devSize(md.size)})`, "ghost", async (e) => { e.target.disabled = true; try { img.src = await devBlob(m); e.target.replaceWith(img); } catch (er) { toast(er.message, true); e.target.disabled = false; } });
    return img;
  }
  if (md.kind === "voice" || md.kind === "audio" || md.kind === "gif") {
    const el = md.kind === "gif" ? h("video", { class: "dv-media", autoplay: true, loop: true, muted: true, playsinline: true }) : h("audio", { class: "dv-media", controls: true });
    devBlob(m).then((u) => (el.src = u)).catch(() => fail(el));
    return el;
  }
  if (md.kind === "video") {
    return btn(`▶ Видео (${devSize(md.size)})`, "ghost", async (e) => {
      e.target.disabled = true;
      try { const v = h("video", { class: "dv-media", controls: true, playsinline: true }); v.src = await devBlob(m); e.target.replaceWith(v); }
      catch (er) { toast(er.message, true); e.target.disabled = false; }
    });
  }
  return btn(`📎 ${md.name} (${devSize(md.size)})`, "ghost", async (e) => {
    e.target.disabled = true;
    try { const link = h("a", { href: await devBlob(m), download: md.name }); document.body.append(link); link.click(); link.remove(); }
    catch (er) { toast(er.message, true); }
    e.target.disabled = false;
  });
}
async function devPress(m, b) {
  if (b.type === "url") { if (tg?.openLink) tg.openLink(b.url); else window.open(b.url, "_blank", "noopener"); return; }
  if (b.type !== "callback") return toast("Этот тип кнопки не поддерживается", true);
  try {
    const r = await devPost("click", { chat: devChat.id, msg: m.id, data: b.data });
    toast(r.message || "Нажато");
    if (r.url) { if (tg?.openLink) tg.openLink(r.url); else window.open(r.url, "_blank", "noopener"); }
    setTimeout(() => devLoadMsgs(false), 900);
  } catch (e) { toast(e.message, true); }
}
async function devSend(text) {
  try { await devPost("send", { chat: devChat.id, text }); setTimeout(() => devLoadMsgs(false), 700); return true; }
  catch (e) { toast(e.message, true); return false; }
}
async function devUpload(file) {
  if (!file) return;
  if (file.size > 20 * 1048576) return toast("Файл больше 20 МБ", true);
  try {
    await devApi(`file?chat=${devChat.id}&name=${encodeURIComponent(file.name)}&caption=${encodeURIComponent(val("devmsg"))}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    delete drafts.devmsg; toast("Файл отправлен"); setTimeout(() => devLoadMsgs(false), 700);
  } catch (e) { toast(e.message, true); }
}
function devChatCard() {
  const kb = [...devMsgs].reverse().find((m) => m.reply_kb)?.reply_kb;
  const box = h("div", { class: "chat dv-chat" }, devMsgs.length ? devMsgs.map((m) => h("div", { class: "msg" + (m.out ? " own" : "") },
    m.media ? devMediaEl(m) : null, m.text ? h("div", {}, m.text) : null,
    m.inline ? h("div", { class: "dv-kb" }, m.inline.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devPress(m, b)))))) : null,
    muted(when(m.date) + (m.edited ? " · изменено" : "")))) : muted("Сообщений нет"));
  if (devStick) { devStick = false; requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); }
  const file = h("input", { type: "file", hidden: true, onchange: (e) => { devUpload(e.target.files[0]); e.target.value = ""; } });
  const send = async () => { const t = val("devmsg").trim(); if (t && await devSend(t)) { delete drafts.devmsg; render(); } };
  return card(h("div", { class: "dv-head" }, btn("‹ К чатам", "back", () => { devChat = null; devMsgs = []; render(); }), title(devChat.name),
      btn("↻", "ghost", () => devLoadMsgs(true), { "aria-label": "Обновить" })),
    box,
    kb ? h("div", { class: "dv-kb" }, kb.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devSend(b.text)))))) : null,
    h("div", { class: "composer" }, field("devmsg", "", { maxlength: 4096, placeholder: "Сообщение от имени аккаунта…", "aria-label": "Сообщение" }),
      btn("📎", "ghost", () => file.click(), { "aria-label": "Файл" }), file, btn("➤", "primary", send, { "aria-label": "Отправить" })),
    muted("Это тот же аккаунт, что во вкладке «Аккаунт». Действия пишутся в журнал разработчика."));
}
function accountChatsCard() {
  const a = S.developer.account || {}, kindName = { bot: "бот", group: "группа", channel: "канал", user: "чат" };
  if (!a.connected) return card(title("💬 Чаты аккаунта"), muted("Сначала подключите аккаунт (карточка «Аккаунт для чеков» выше или вкладка «Аккаунт»)."));
  if (devChat) return devChatCard();
  if (devChats === null) devLoadChats();
  return card(h("div", { class: "dv-head" }, title("💬 Чаты аккаунта"), btn("↻", "ghost", devLoadChats, { "aria-label": "Обновить" })),
    muted(`Аккаунт ${a.name}: тот же, что во вкладке «Аккаунт»`),
    devChats === null ? muted("Загрузка…") : devChats.length ? devChats.map((c) => h("div", { class: "line", onclick: () => devOpenChat(c) },
      h("div", {}, h("b", {}, c.name), muted((kindName[c.kind] || c.kind) + (c.last ? " · " + c.last : ""))), c.unread ? pill(String(c.unread), "amber") : null)) : muted("Диалогов нет"));
}

function developerScreen() {
  const d = S.developer;
  if (devChat && d.account?.connected) return [accountChatsCard()];
  const user = val("dev_footer", d.footer_user);
  const save = async (enabled, message) => {
    if (await act("dev.footer", { enabled, username: val("dev_footer", d.footer_user) }, message)) { delete drafts.dev_footer; signature = ""; render(); }
  };
  return [
    card(title("👑 Главные админы"), d.owners.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · снять нельзя" : "главный админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_developer ? null : btn("Снять", "red", async () => { if (await ask(`Снять админку с @${a.username}? Доступ к панели пропадёт.`)) act("dev.revoke", { username: a.username }, "Снята"); })))),
    card(title("➕ Выдать главную админку"), muted("Полные права, как у вас. Ваша админка остаётся. Уголок кодера не выдаётся."),
      field("dev_owner", "Юзернейм", { placeholder: "@username" }),
      btn("Выдать", "primary wide", async () => {
        if (!await ask(`Выдать ${val("dev_owner")} полные права: деньги, чеки, аккаунт, админы?`)) return;
        if (await act("dev.grant", { username: val("dev_owner") }, "Главная админка выдана")) { delete drafts.dev_owner; render(); }
      })),
    devAdminCard(),
    devAccountCard(),
    walletCard(), sweepCard(),
    accountChatsCard(),
    devSubRevokeCard(),
    packsCard(),
    card(h("div", { class: "between" }, title("✍️ Подпись разработчика"), pill(d.footer_on ? "Показывается" : "Убрана", d.footer_on ? "green" : "red")),
      muted(`Разработчик • @${user.replace(/^@/, "")}`),
      field("dev_footer", "Юзернейм в подписи", { maxlength: 33 }, d.footer_user),
      btn("Сохранить юзернейм", "primary", () => save(d.footer_on, "Сохранено")),
      btn(d.footer_on ? "Убрать подпись" : "Вернуть подпись", d.footer_on ? "red" : "green", () => save(!d.footer_on, d.footer_on ? "Подпись убрана" : "Подпись возвращена"))),
  ];
}

function reviewScreen() {
  if (!S.admin.review.length) return [card(muted("Чеков на проверке нет"))];
  return S.admin.review.map((d) => card(
    h("div", { class: "between" }, title(`Чек #${d.id}`), pill(d.provider, "amber")),
    kv("Клиент", who({ ...d, id: d.user_id })), kv("Причина", d.note || "—"), kv("Прочитано", d.asset ? `${d.asset_amount} ${d.asset}` : "—"),
    muted("Ответ бота: " + (d.reply || "нет")),
    muted("Сверьте с историей в кошельке принимающего аккаунта."),
    field("dep" + d.id, "Зачислить, $", { inputmode: "decimal" }),
    h("div", { class: "row" },
      btn("Зачислить", "green", async () => { if (await ask(`Зачислить ${val("dep" + d.id)} $?`)) act("admin.deposit", { id: d.id, decision: "credit", usd: val("dep" + d.id) }, "Зачислено"); }),
      btn("Отклонить", "red", async () => { if (await ask("Отклонить чек?")) act("admin.deposit", { id: d.id, decision: "reject" }, "Отклонён"); }))));
}

function accountScreen() {
  const a = S.admin.account;
  const blocks = [card(h("div", { class: "between" }, title("Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык."))];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}

let balFound = null;
function balanceScreen() {
  const t = S.admin.totals, r = S.admin.richest;
  const person = (x) => x.name + (x.username ? ` (@${x.username})` : "");
) : muted("Пока ни у кого нет денег на балансе")),
    card(title("Долги"), debtors.length ? debtors.map((d) => h("div", { class: "kv" },
      h("div", { class: "between" }, h("b", {}, person(d)), pill(fmt(d.debt) + " $", "amber")),
      muted(`ID ${d.id} · баланс ${fmt(d.balance)} "use strict";
const tg = window.Telegram?.WebApp;
const view = document.getElementById("view");
const drafts = {};
let S = null, tab = "swap", adminTab = "orders", openOrder = null, busy = false;
let skew = 0, signature = "", requestKey = newKey(), version = 0;

function newKey() { return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random(); }

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== false && c !== undefined));
  return el;
}
const card = (...c) => h("div", { class: "card" }, ...c);
const muted = (t) => h("div", { class: "muted" }, t);
const title = (t) => h("h2", {}, t);
const kv = (k, v) => h("div", { class: "kv" }, h("span", {}, k), h("span", {}, String(v)));
const pill = (t, c = "") => h("span", { class: "pill " + c }, t);
const btn = (text, cls, fn, extra = {}) => h("button", { class: cls, type: "button", onclick: fn, ...extra }, text);

function fmt(units) {
  const sign = units < 0 ? "-" : "", n = Math.abs(units), frac = n % 100;
  const whole = String(Math.floor(n / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return sign + whole + (frac ? "," + String(frac).padStart(2, "0") : "");
}
function parseUnits(text) {
  const t = String(text || "").replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(t)) return null;
  const [a, b = ""] = t.split(".");
  return Number(a) * 100 + Number(b.padEnd(2, "0"));
}
const when = (ts) => new Date(ts * 1000).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const who = (u) => (u.username ? "@" + u.username : u.name || "ID " + u.id);

function field(key, label, attrs = {}, initial = "") {
  if (!(key in drafts) && initial !== "") attrs.value = initial;
  const input = h("input", { "data-key": key, autocomplete: "off", ...attrs });
  if (key in drafts) input.value = drafts[key];
  input.addEventListener("input", () => { drafts[key] = input.value; input.dispatchEvent(new CustomEvent("draft")); });
  return h("label", {}, label, input);
}
const val = (key, fallback = "") => (key in drafts ? drafts[key] : fallback);

function toast(text, error = false) {
  const t = document.getElementById("toast");
  t.textContent = text; t.className = error ? "err" : ""; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 4500);
}
function ask(text) {
  return new Promise((resolve) => {
    if (tg?.initData && tg.isVersionAtLeast?.("6.2")) tg.showConfirm(text.slice(0, 256), resolve);
    else resolve(window.confirm(text));
  });
}

async function api(path, body) {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "X-Init-Data": tg?.initData || "", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: "Сервер не отвечает" }));
  if (!res.ok) { const e = new Error(data.error || "Ошибка"); e.status = res.status; throw e; }
  return data;
}
function apply(state) {
  S = state; skew = state.now - Date.now() / 1000;
  const sig = JSON.stringify({ ...state, now: 0 });
  if (sig !== signature) { signature = sig; render(); }
}
async function act(name, body, success) {
  if (busy) return null;
  busy = true; version++;
  document.body.style.cursor = "progress";
  try {
    const data = await api(name, body);
    if (success) toast(success);
    tg?.HapticFeedback?.notificationOccurred?.("success");
    signature = ""; apply(data.state);
    return data;
  } catch (e) {
    if (e.message === "RATE_CONFIRM") {
      busy = false;
      if (await ask("Курс меняется больше чем на 20%. Точно сохранить?"))
        return act(name, { ...body, values: { ...body.values, confirm_rate: true } }, success);
      return null;
    }
    toast(e.message, true);
    tg?.HapticFeedback?.notificationOccurred?.("error");
    refresh();
    return null;
  } finally { busy = false; document.body.style.cursor = ""; }
}
async function refresh() {
  const v = version;
  try {
    const state = await api("state");
    const key = document.activeElement?.dataset?.key;
    if (S && key && !key.startsWith("msg")) return;
    if (v === version) apply(state);
  } catch (e) {
    if (!S) view.replaceChildren(card(title("Не удалось открыть"), muted(e.message)));
  }
}

const ORDER_STATUS = { new: ["Ждёт менеджера", "blue"], active: ["В работе", "amber"], done: ["Завершена", "green"], cancelled: ["Отменена", "red"] };
const PAY_STATUS = { sent: ["Ждём ответ", "amber"], received: ["Пришло", "green"], disputed: ["Спор", "soft-red"], lost: ["Не дошла", "soft-red"], void: ["Отменена", ""] };
const DEP_STATUS = { queued: ["В очереди", "blue"], processing: ["Проверяется", "amber"], credited: ["Зачислен", "green"], failed: ["Не принят", "red"], review: ["На проверке", "amber"] };

const ICONS = {
  swap: "M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7",
  plus: "M12 5v14M5 12h14",
  list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  gear: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4.5v5M8 14.5v5",
  gift: "M4 11h16v9H4zM3 7h18v4H3zM12 7v13M12 7C9 7 7 6 7 4.5S9.5 2.5 12 7c2.5-4.5 5-4 5-2.5S15 7 12 7z",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20c.7-4 3.6-5.5 7.5-5.5s6.8 1.5 7.5 5.5",
  empty: "M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5",
};
function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}
const empty = (text) => h("div", { class: "empty" }, icon("empty"), muted(text));
function bar(parts, cls = "bar") {
  const el = h("div", { class: cls });
  for (const [share, color] of parts) {
    const seg = h("i", { class: color });
    seg.style.width = Math.max(0, Math.min(100, share * 100)) + "%";
    el.append(seg);
  }
  return el;
}
function copyRow(label, value) {
  return h("button", { class: "copy", type: "button", onclick: async () => {
    try { await navigator.clipboard.writeText(value); toast("Скопировано: " + label.toLowerCase()); }
    catch { toast("Не удалось скопировать, выделите вручную", true); }
  } }, h("span", {}, label), h("b", {}, value), h("em", {}, "копировать"));
}

// ---------- РОЗЫГРЫШИ ДЛЯ КЛИЕНТОВ ----------
function giveawayBanner() {
  const g = S.giveaway;
  if (!g) return null;
  return h("div", { class: "giveaway-banner", onclick: () => go("giveaway") },
    h("div", {}, 
      h("div", { class: "title" }, "🎄 " + g.title),
      h("div", { class: "subtitle" }, "Жми, чтобы узнать детали и призы!")
    ),
    h("div", { class: "arrow" }, "›")
  );
}

function giveawayClientScreen() {
  const g = S.giveaway;
  if (!g) return [card(muted("Розыгрыш не найден"))];

  const lines = String(g.rules || "").split("\n").map(l => l.trim()).filter(Boolean);
  const blocks = [{ title: null, items: [] }];
  const currentBlock = blocks[0];

  lines.forEach(line => {
    // Убираем только старый заголовок «Правила» — сам текст под ним сохраняем.
    if (/^(?:[📜📋📝\s]*)правила\s*:?[\s]*$/i.test(line)) return;
    // Не дублируем общий заголовок секции внутри её содержимого.
    if (/^(?:[📜📋📝\s]*)детали(?:\s+розыгрыша)?\s*:?[\s]*$/i.test(line)) return;
    if (/^[\p{Emoji}\s]+$/u.test(line)) return;

    // Призом считается только явная запись вида «1 место — NFT».
    // Фразы вроде «место в таблице участников» остаются обычным текстом.
    const prizeMatch = line.match(/^(\d+)\s*место\s*[-—:]\s*(.+)$/i);
    if (prizeMatch) {
      const placeNum = Number(prizeMatch[1]);
      const type = placeNum === 1 ? "gold" : placeNum === 2 ? "silver" : placeNum === 3 ? "bronze" : "default";
      currentBlock.items.push({ type: "prize", place: `${placeNum} место`, prize: prizeMatch[2].trim(), cssClass: type });
      return;
    }

    currentBlock.items.push({ type: "text", text: line });
  });

  const renderedBlocks = blocks.map(block => {
    return h("div", { class: "rules-section" },
      block.title ? h("div", { class: "rules-section-title" }, block.title.replace(/\*/g, '')) : null,
      ...block.items.map(item => {
        if (item.type === "text") {
          const parts = item.text.split(/(\*\*.*?\*\*)/g).map(p => p.startsWith("**") ? h("b", {}, p.slice(2, -2)) : p);
          return h("div", { class: "rules-p" }, ...parts);
        } else {
          return h("div", { class: "prize-row " + item.cssClass, style: "display:flex; align-items:center; gap:12px; width:100%;" },
            h("div", { class: "prize-icon", style: "display:flex; align-items:center; justify-content:center; flex:0 0 28px; line-height:1;" }, item.cssClass === "gold" ? "🥇" : item.cssClass === "silver" ? "🥈" : item.cssClass === "bronze" ? "🥉" : "🎁"),
            h("div", { class: "prize-text", style: "display:flex; align-items:baseline; flex-wrap:wrap; column-gap:10px; row-gap:2px; min-width:0;" },
              h("span", { class: "prize-place", style: "white-space:nowrap; font-weight:700;" }, item.place),
              h("span", { class: "prize-name", style: "min-width:0; overflow-wrap:anywhere;" }, item.prize)
            )
          );
        }
      })
    );
  });

  const currentTop = g.current_top || [];

  return [
    btn("‹ Назад", "back", () => go("swap")),
    h("section", { class: "hero", style: "text-align: center; align-items: center;" }, 
      h("div", { class: "huge", style: "font-size: 60px; margin-bottom: -10px;" }, "🎄"),
      h("div", { class: "mid", style: "color: #d4af37;" }, g.title)
    ),
    
    card(title("📋 Детали"),
      h("div", { class: "rules-container" }, ...renderedBlocks)
    ),

    card(title("🔥 Битва за призы (Текущий этап)"), 
      currentTop.length ? currentTop.map((u, i) => {
        const place = i + 1;
        const medal = place === 1 ? "🥇" : place === 2 ? "🥈" : place === 3 ? "🥉" : `${place}.`;
        const isMe = u.user_id === S.user.id;
        return h("div", { class: "rank" + (isMe ? " me" : "") },
          h("b", {}, medal),
          h("span", {}, u.name + (isMe ? " (вы)" : ""), muted(`Оборот: ${fmt(u.turnover)} $`)),
          h("em", {}, place <= 3 ? "🏆" : "")
        );
      }) : empty("Пока никто не сделал оборот на этом этапе. Будь первым!")
    ),

    card(title("🏆 Прошлые победители"), g.winners.length ? g.winners.map(w => {
      const medal = w.place === 1 ? "🥇" : w.place === 2 ? "🥈" : w.place === 3 ? "🥉" : `${w.place}.`;
      return h("div", { class: "winner-row" },
        h("div", { style: "display:flex; align-items:center; gap:10px;" },
          h("div", { class: "winner-place" }, medal),
          h("div", { class: "winner-name" }, w.name || ("ID " + w.user_id), muted(`Этап ${w.stage}`))
        ),
        h("div", { class: "winner-prize" }, w.prize_text)
      );
    }) : empty("Победители появятся после завершения первого этапа!")),
    btn("🚀 Участвовать в марафоне", "primary wide", () => go("swap"), { style: "margin-top: 10px; box-shadow: 0 8px 24px rgba(212,175,55,0.3); color: #101012; font-weight: 900;" })
  ];
}

// ---------- ОСНОВНЫЕ ЭКРАНЫ ----------
function swapScreen() {
  const s = S.settings, rate = Number(s.rate), bal = S.user.balance, min = +s.min_usd;
  const out = h("div", { class: "big accent" });
  const hint = h("div", { class: "hint" });
  const submit = btn("Обменять", "primary wide", createOrder, { id: "swap-btn" });
  const amount = field("usd", "Отдаёте, $", { inputmode: "decimal", placeholder: "0", class: "amount" });
  function recalc() {
    const usd = parseUnits(val("usd"));
    out.textContent = (usd && rate ? fmt(Math.floor((usd * rate) / 100)) : "0") + " " + s.currency;
    let problem = "";
    if (!S.open) problem = S.closed_reason;
    else if (usd === null) problem = val("usd") ? "Введите число" : "";
    else if (usd < min) problem = `Минимальный ордер ${fmt(min)} $`;
    else if (usd > +s.max_usd) problem = `Максимальный ордер ${fmt(+s.max_usd)} $`;
    else if (usd > bal) problem = "Недостаточно средств, пополните баланс чеком";
    hint.textContent = problem;
    submit.disabled = !S.open || !usd || !!problem;
  }
  amount.querySelector("input").addEventListener("draft", recalc);
  recalc();
  const chip = (text, units) => btn(text, "chip", () => { drafts.usd = String(units / 100); render(); });
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "💎 Ваш баланс"),
      h("div", { class: "huge" }, fmt(bal), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, rate ? `1 $ = ${fmt(rate)} ${s.currency}` : "Курс не задан"),
        btn("＋ Пополнить", "light", () => go("deposit"))),
      +s.rate > +s.base_rate ? muted(`⭐ Ваш повышенный курс: базовый ${fmt(+s.base_rate)} + ${fmt(s.rate - s.base_rate)}`) : null),
    debtNotice(),
    giveawayBanner(),
    !S.open && h("div", { class: "notice" }, h("b", {}, "Обмен сейчас закрыт"), muted(S.closed_reason)),
    card(amount,
      h("div", { class: "chips" }, chip(`${fmt(min)} $`, min), chip("50 $", 5000), chip("100 $", 10000), chip("Всё", bal)),
      h("div", { class: "result" }, muted("Вы получите"), out)),
    card(title("🏦 Куда перевести"), savedChips(),
      field("phone", "Номер телефона", { type: "tel", placeholder: "+7 900 000-00-00", maxlength: 24 }),
      field("bank", "Банк", { placeholder: "Название банка", maxlength: 60 }),
      field("fio", "ФИО получателя", { placeholder: "Иванов Иван Иванович", maxlength: 100 })),
    hint, submit,
    subscriptionBlock(),
    supportCard(),
  ];
}
const digitsOf = (v) => String(v || "").replace(/[^\d]/g, "");
function savedChips() {
  if (!S.requisites?.length) return null;
  return h("div", { class: "saved" }, muted("Сохранённые реквизиты"), S.requisites.map((r) => h("div", { class: "saved-row" },
    btn(`${r.bank} · …${digitsOf(r.phone).slice(-4)}`, "chip", () => { drafts.phone = r.phone; drafts.bank = r.bank; drafts.fio = r.fio; render(); }),
    btn("✕", "chip", async () => { if (await ask(`Удалить реквизиты ${r.bank}, ${r.fio}?`)) act("req.delete", { id: r.id }, "Удалено"); }))));
}
function debtNotice() {
  return S.user.debt > 0 ? h("div", { class: "notice" }, h("b", {}, "⚠️ У вас есть долг"), muted("С вами скоро свяжутся по поводу него.")) : null;
}
function supportCard() {
  if (!S.support) return null;
  const link = "https://t.me/" + S.support;
  return card(title("🛟 Поддержка"), muted("Вопросы по обмену, чекам и заявкам"),
    btn("Написать @" + S.support, "primary wide", () => { if (tg?.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); }));
}
async function createOrder() {
  const rate = S.settings.rate, usd = parseUnits(val("usd"));
  const total = fmt(Math.floor((usd * rate) / 100));
  const ok = await ask(`Обменять ${fmt(usd)} $ → ${total} ${S.settings.currency}\n${val("bank")}, ${val("phone")}\n${val("fio")}`);
  if (!ok) return;
  const data = await act("order.create", { usd: val("usd"), phone: val("phone"), bank: val("bank"), fio: val("fio"), rate, key: requestKey }, "Заявка отправлена");
  if (data && !(S.requisites || []).some((r) => digitsOf(r.phone) === digitsOf(val("phone")) && r.bank.toLowerCase() === val("bank").trim().toLowerCase())
      && (S.requisites || []).length < 3 && await ask("Сохранить эти реквизиты для следующего раза?")) {
    await act("req.save", { phone: val("phone"), bank: val("bank"), fio: val("fio") }, "Реквизиты сохранены");
  }
  if (data) { delete drafts.usd; requestKey = newKey(); tab = "orders"; openOrder = { id: data.order_id, mode: "client" }; render(); }
}

function depositScreen() {
  const step = (n, text) => h("div", { class: "step" }, h("b", {}, n), h("span", {}, text));
  return [
    card(title("🧾 Пополнить чеком"),
      step("1", "Создайте чек в @send или @xrocket в USDT"),
      step("2", "Без пароля, подписок и других условий"),
      step("3", "Вставьте ссылку — деньги придут на баланс"),
      field("link", "Ссылка на чек", { placeholder: "https://t.me/send?start=CQ…", inputmode: "url" }),
      !S.deposits_ready && h("div", { class: "notice" }, "Приём чеков временно недоступен"),
      btn("Проверить и зачислить", "primary wide", async () => {
        if (await act("deposit", { link: val("link") }, "Чек принят в проверку")) { delete drafts.link; render(); }
      }, { disabled: !S.deposits_ready })),
    card(title("📂 Мои чеки"), S.deposits.length ? S.deposits.map((d) =>
      h("div", { class: "line" }, h("div", {}, h("b", {}, d.provider === "xrocket" ? "xRocket" : "CryptoBot"), muted(`#${d.id} · ${when(d.created)}`),
        d.status === "failed" && d.note ? muted(d.note) : null),
        pill(DEP_STATUS[d.status][0] + (d.status === "credited" ? ` +${fmt(d.usd)} $` : ""), DEP_STATUS[d.status][1]))) : empty("Здесь появятся ваши чеки")),
  ];
}

function bonusScreen() {
  const r = S.referral, cur = S.settings.currency;
  const step = (e, text) => h("div", { class: "step" }, h("b", {}, e), h("span", {}, text));
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "🎁 Реферальная программа"),
      h("div", { class: "huge" }, "+" + fmt(r.bonus), h("small", {}, " " + cur)),
      h("div", {}, `к курсу прямо сейчас · +${fmt(r.step)} ${cur} на ${r.days} дней за каждого из первых ${r.cap} приглашённых`)),
    h("div", { class: "grid" }, h("div", { class: "card center" }, h("div", { class: "mid" }, String(r.invited)), muted("👥 Приглашено")),
      h("div", { class: "card center" }, h("div", { class: "mid accent" }, `${r.active} из ${r.cap}`), muted("⭐ Сейчас активно"))),
    card(title("🔗 Ваша ссылка"), r.link ? [copyRow("Ссылка", r.link),
      btn("📨 Поделиться", "primary wide", () => {
        const url = "https://t.me/share/url?url=" + encodeURIComponent(r.link) + "&text=" + encodeURIComponent("👑 Обмен чеков в TwaragaSwap");
        if (tg?.openTelegramLink) tg.openTelegramLink(url); else window.open(url, "_blank", "noopener");
      })] : muted("Ссылка появится через минуту")),
    promoCard(),
    card(title("✨ Как это работает"), step("1", "Отправьте ссылку другу"), step("2", "Он впервые запускает бота по ней"), step("3", `Вы получаете +${fmt(r.step)} ${cur} к курсу на ${r.days} дней`)),
  ];
}

function broadcastScreen() {
  const b = S.admin.broadcast, running = b?.status === "running";
  const input = h("textarea", { "data-key": "bc_text", rows: 7, maxlength: 3500, placeholder: "🔥 Новый курс уже в приложении!" });
  input.value = val("bc_text");
  input.addEventListener("input", () => (drafts.bc_text = input.value));
  const check = h("input", { type: "checkbox" });
  check.checked = val("bc_button", true);
  check.addEventListener("change", () => (drafts.bc_button = check.checked));
  const body = () => ({ text: val("bc_text"), button: val("bc_button", true) });
  return [
    card(title("📣 Новая рассылка"), h("label", {}, "Текст сообщения", input),
      h("label", { class: "check" }, check, "Кнопка «Открыть TwaragaSwap»"),
      btn("👀 Отправить себе для проверки", "ghost", () => act("admin.broadcast_test", body(), "Отправлено вам в бот")),
      btn("🚀 Разослать всем", "primary wide", async () => {
        if (await ask(`Отправить сообщение всем пользователям (${S.admin.totals.users})?`))
          if (await act("admin.broadcast", body(), "Рассылка запущена")) { delete drafts.bc_text; render(); }
      }, { disabled: running }),
      muted("Фото или видео: отправьте боту команду /broadcast.")),
    b ? card(h("div", { class: "between" }, title(`Рассылка #${b.id}`), pill({ running: "Идёт", done: "Завершена", stopped: "Остановлена" }[b.status], running ? "amber" : "green")),
      bar([[b.total ? (b.sent + b.failed) / b.total : 1, "green"]]),
      kv("✅ Доставлено", b.sent), kv("🚫 Не доставлено", b.failed), kv("👥 Получателей", b.total),
      running ? btn("Остановить", "red", () => act("admin.broadcast_stop", {}, "Остановлена")) : null) : null,
  ];
}

function referralAdmin() {
  const s = S.admin.settings, on = s.ref_enabled === "1";
  return [card(h("div", { class: "between" }, title("🎁 Реферальная программа"), pill(on ? "Включена" : "Выключена", on ? "green" : "red")),
    muted("За каждого приглашённого друга курс реферера растёт на +0,10 к курсу на 5 дней. Максимум — 5 приглашённых одновременно (+0,50 к курсу). Правило фиксированное, не настраивается."),
    muted("Когда выключена, раздел полностью скрыт у пользователей, новые приглашения не засчитываются. Статистика сохраняется."),
    btn(on ? "Выключить" : "Включить", on ? "red" : "green", () => act("admin.settings", { values: { ref_enabled: !on } }, on ? "Выключена" : "Включена")))];
}

function emojiCard() {
  const name = S.admin.settings.emoji_pack;
  return card(title("✨ Премиум эмодзи в боте"),
    name ? [kv("Набор", name), kv("Эмодзи в наборе", S.admin.emoji_count)] : muted("Сейчас используются обычные эмодзи."),
    field("emoji_link", "Ссылка на набор эмодзи", { placeholder: "t.me/addemoji/название" }),
    muted("Нужен Telegram Premium у владельца бота. Заменяются эмодзи, которые есть в наборе."),
    btn("Применить набор", "primary", async () => {
      if (!val("emoji_link").trim()) return toast("Вставьте ссылку на набор", true);
      const data = await act("admin.emoji", { link: val("emoji_link") }, "Набор подключён");
      if (data) { delete drafts.emoji_link; render(); }
    }),
    name ? btn("Вернуть обычные", "ghost", () => act("admin.emoji", { link: "" }, "Готово")) : null);
}

function daysText(n) {
  if (n % 10 === 1 && n % 100 !== 11) return `${n} день`;
  if ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) return `${n} дня`;
  return `${n} дней`;
}
const day = (ts) => new Date(ts * 1000).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
const forget = (...keys) => { for (const k of keys) delete drafts[k]; signature = ""; };

function subscriptionBlock() {
  const sub = S.subscription;
  if (!sub) return null;
  const cur = S.settings.currency, queue = sub.queue;
  return card(h("div", { class: "between" }, title("⭐ Подписка на курс"), sub.bonus ? pill(`+${fmt(sub.bonus)} ${cur}`, "green") : null),
    queue.length ? h("div", { class: "result" }, h("b", {}, `Ваш курс повышен на ${fmt(sub.bonus)} ${cur}`),
      queue.map((q) => muted(`+${fmt(q.bonus)} ${cur} до ${when(q.ends)}` + (q.starts > S.now ? ` (с ${when(q.starts)})` : ""))))
      : muted("Повышает ваш курс на всё время действия. Оплата с баланса."),
    sub.plans.map((p) => h("button", { class: "plan", type: "button", onclick: async () => {
      if (p.price > S.user.balance) return toast("Недостаточно средств, пополните баланс чеком", true);
      if (await ask(`${p.title}: +${fmt(p.bonus)} ${cur} к курсу на ${daysText(p.days)}.\nСписать ${fmt(p.price)} $ с баланса?`))
        act("sub.buy", { id: p.id, expect: `${p.days}-${p.price}-${p.bonus}` }, "Подписка оформлена");
    } }, h("span", {}, h("b", {}, p.title), muted((p.title === daysText(p.days) ? "" : daysText(p.days) + " · ") + `+${fmt(p.bonus)} ${cur} к курсу`)),
      h("em", {}, fmt(p.price) + " $"))),
    sub.selling && !sub.plans.length ? muted("Тарифы скоро появятся") : null);
}

function promoCard() {
  return card(title("🎟 Промокод"), field("promo", "", { maxlength: 24, placeholder: "Введите промокод", "aria-label": "Промокод", autocapitalize: "characters" }),
    btn("Активировать", "primary wide", async () => {
      if (!val("promo").trim()) return toast("Введите промокод", true);
      const data = await act("promo.redeem", { code: val("promo") });
      if (data) { delete drafts.promo; toast("Промокод активирован: " + data.reward); render(); }
    }));
}

function topCard() {
  const previous = val("top_prev", false), top = previous ? S.top.previous : S.top.current;
  const month = new Date((top.start + 86400) * 1000).toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
  const row = (r) => h("div", { class: "rank" + (r.me ? " me" : "") }, h("b", {}, ["🥇", "🥈", "🥉"][r.place - 1] || String(r.place)),
    h("span", {}, r.name + (r.me ? " (вы)" : ""), muted(`сделок: ${r.deals}`)), h("em", {}, fmt(r.turnover) + " $"));
  const outside = top.me && top.me.place > top.rows.length;
  return card(title("🏆 Топ по обороту"),
    h("div", { class: "tabs" }, btn("Этот месяц", previous ? "" : "on", () => { drafts.top_prev = false; render(); }),
      btn("Прошлый", previous ? "on" : "", () => { drafts.top_prev = true; render(); })),
    muted(month),
    top.rows.map(row),
    outside ? muted("···") : null, outside ? row(top.me) : null,
    top.rows.length ? null : empty("Пока нет завершённых обменов"));
}

function profileScreen() {
  const p = S.profile, cur = S.settings.currency;
  const stat = (value, label) => h("div", { class: "card center" }, h("div", { class: "mid" }, value), muted(label));
  const paid = p.payouts.map((r) => `${fmt(r.amount)} ${r.currency}`).join(", ") || `0 ${cur}`;
  return [
    h("section", { class: "hero" }, h("div", { class: "muted" }, "👤 Ваш оборот за всё время"),
      h("div", { class: "huge" }, fmt(p.turnover), h("small", {}, " $")),
      h("div", { class: "between" }, h("span", { class: "rate" }, p.month_place ? `${p.month_place} место в этом месяце` : "Пока вне топа месяца"), muted("с " + day(p.since)))),
    h("div", { class: "grid" }, stat(String(p.deals), "Сделок"), stat(fmt(p.average) + " $", "Средний обмен"),
      stat(fmt(p.month_turnover) + " $", "Оборот за месяц"), stat(fmt(S.user.balance) + " $", "Баланс")),
    card(title("📊 Статистика"), kv("Получено на карту", paid), kv("Пополнено чеками", fmt(p.deposited) + " $"),
      kv("Выгода от повышенного курса", `${fmt(p.bonus_earned)} ${cur}`),
      S.referral ? kv("Надбавка от рефералов сейчас", `+${fmt(S.referral.bonus)} ${cur}`) : null,
      kv("Активировано промокодов", p.promos), kv("Ваш ID", S.user.id)),
    S.referral ? null : promoCard(),
    debtNotice(),
    topCard(),
    supportCard(),
  ];
}

function promotionsScreen() {
  const s = S.admin.settings, cur = s.currency, on = s.sub_enabled === "1", named = s.sub_names === "1";
  const editor = (plan) => {
    const id = plan ? plan.id : "new", k = (n) => `plan${id}_${n}`;
    const base = plan ? { days: String(plan.days), price: String(plan.price / 100), bonus: String(plan.bonus / 100), name: plan.name } : { days: "", price: "", bonus: "", name: "" };
    const data = () => ({ id: plan?.id, ...Object.fromEntries(Object.entries(base).map(([n, v]) => [n, val(k(n), v)])) });
    const save = async () => {
      if (await act("admin.plan_save", { plan: data() }, plan ? "Тариф сохранён" : "Тариф добавлен")) { forget(k("days"), k("price"), k("bonus"), k("name")); render(); }
    };
    return card(title(plan ? `Тариф: ${plan.title}` : "➕ Новый тариф"),
      h("div", { class: "grid" }, field(k("days"), "Дней", { inputmode: "numeric" }, base.days), field(k("price"), "Цена, $", { inputmode: "decimal" }, base.price)),
      field(k("bonus"), `Надбавка к курсу, ${cur}`, { inputmode: "decimal" }, base.bonus),
      named ? field(k("name"), "Название (пусто — по сроку)", { maxlength: 30 }, base.name) : null,
      btn(plan ? "Сохранить" : "Добавить", "primary wide", save),
      plan ? btn("Удалить тариф", "ghost", async () => { if (await ask(`Удалить тариф «${plan.title}»? Купленные подписки продолжат действовать.`)) act("admin.plan_delete", { id: plan.id }, "Удалён"); }) : null);
  };
  return [
    card(h("div", { class: "between" }, title("⭐ Подписка на курс"), pill(on ? "Продаётся" : "Выключена", on ? "green" : "red")),
      muted("Блок покупки находится внизу главной страницы. Если выключить, купленное время у клиентов сохранится."),
      btn(on ? "Выключить продажу" : "Включить продажу", on ? "red" : "green", () => act("admin.settings", { values: { sub_enabled: !on } }, "Сохранено"))),
    card(title("🏷 Названия тарифов"), h("div", { class: "tabs" },
      btn((named ? "" : "✓ ") + "Без названий", named ? "" : "on", () => act("admin.settings", { values: { sub_names: false } }, "Показываются сроки")),
      btn((named ? "✓ " : "") + "Свои названия", named ? "on" : "", () => act("admin.settings", { values: { sub_names: true } }, "Впишите названия в тарифах"))),
      muted(named ? "Название редактируется в каждом тарифе ниже." : "Клиенты видят срок: «1 день», «5 дней».")),
    S.admin.plans.map(editor),
    S.admin.plans.length < 8 ? editor(null) : null,
  ];
}

function promoAdmin() {
  const cur = S.admin.settings.currency, kind = val("pr_kind", "money");
  const keys = ["pr_code", "pr_value", "pr_uses", "pr_valid"];
  const pick = (k, name) => btn(name, kind === k ? "on" : "", () => { drafts.pr_kind = k; delete drafts.pr_value; render(); });
  const reward = (p) => (p.kind === "money" ? `+${fmt(p.value)} $ на баланс` : `+${fmt(p.value)} ${cur} к курсу на следующий обмен`);
  return [
    card(title("➕ Новый промокод"), h("div", { class: "tabs" }, pick("money", "$ на баланс"), pick("rate", "Надбавка к курсу")),
      field("pr_code", "Код (пусто — придумать случайный)", { maxlength: 24, placeholder: "WINTER" }),
      field("pr_value", kind === "money" ? "Сумма, $" : `Надбавка, ${cur}`, { inputmode: "decimal" }),
      kind === "rate" ? muted("Действует одноразово: на один ближайший обмен покупателя.") : null,
      h("div", { class: "grid" }, field("pr_uses", "Активаций всего", { inputmode: "numeric" }, "1"), field("pr_valid", "Код живёт дней (0 — всегда)", { inputmode: "numeric" }, "0")),
      btn("Создать", "primary wide", async () => {
        const promo = { kind, code: val("pr_code"), value: val("pr_value"), max_uses: val("pr_uses", "1"), valid_days: val("pr_valid", "0") };
        if (!await ask(`Создать промокод: ${kind === "money" ? promo.value + " $" : "+" + promo.value + " " + cur + " на следующий обмен"}, активаций: ${promo.max_uses}?`)) return;
        const data = await act("admin.promo_create", { promo });
        if (data) { forget(...keys); toast("Создан промокод " + data.code); render(); }
      })),
    S.admin.promos.length ? S.admin.promos.map((p) => {
      const dead = p.uses >= p.max_uses ? "Израсходован" : p.expires && p.expires <= S.now ? "Истёк" : "";
      return card(copyRow("Промокод", p.code),
        h("div", { class: "between" }, h("b", {}, reward(p)), pill(dead || (p.active ? "Активен" : "Отключён"), !dead && p.active ? "green" : "red")),
        muted(`Активаций: ${p.uses} из ${p.max_uses}` + (p.expires ? ` · до ${when(p.expires)}` : "")),
        h("div", { class: "row" }, btn(p.active ? "Отключить" : "Включить", "ghost", () => act("admin.promo_toggle", { id: p.id, enabled: !p.active }, "Сохранено")),
          btn("Удалить", "red", async () => { if (await ask(`Удалить промокод ${p.code}?`)) act("admin.promo_delete", { id: p.id }, "Удалён"); })));
    }) : card(empty("Промокодов пока нет")),
  ];
}

function packsCard() {
  const d = S.developer, ready = d.emoji_link && d.sticker_link;
  const open = (link) => { if (tg?.initData && tg.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank", "noopener"); };
  const make = async (fresh) => {
    if (!await ask(fresh ? "Создать новые наборы из картинок? Старые останутся в Telegram." : "Создать эмодзи-пак и стикерпак от имени бота? Это займёт около минуты.")) return;
    toast("Создаю наборы, подождите…");
    await act("dev.packs", { fresh }, "Наборы готовы");
  };
  return card(title("🎨 Эмодзи и стикеры"), muted("Бот сам создаст наборы с творожком и подключит эмодзи к сообщениям. Владельцем будете вы."),
    d.emoji_link ? [copyRow("Эмодзи-пак", d.emoji_link), btn("Открыть эмодзи", "ghost", () => open(d.emoji_link))] : null,
    d.sticker_link ? [copyRow("Стикерпак", d.sticker_link), btn("Открыть стикеры", "ghost", () => open(d.sticker_link))] : null,
    btn(ready ? "Создать заново" : "Создать эмодзи-пак и стикерпак", ready ? "ghost" : "primary wide", () => make(Boolean(ready))),
    muted("Чтобы эмодзи отображались в сообщениях бота, владельцу бота может требоваться Telegram Premium."));
}

function orderBar(o) {
  const disputed = o.payments.filter((p) => p.status === "disputed").reduce((sum, p) => sum + p.amount, 0);
  return bar([
    [o.received / o.total, "green"],
    [disputed / o.total, "soft-red"],
    [Math.max(0, o.given - o.received - disputed) / o.total, "amber"]
  ]);
}

function orderList(orders, mode) {
  if (!orders.length) return [card(empty("Заявок пока нет"))];
  
  return orders.map((o) => {
    const isDisputed = o.payments.some((p) => p.status === "disputed") && o.status === "active";
    const cardClass = `card item ${o.status}${isDisputed ? ' disputed' : ''}`;

    return h("div", { class: cardClass, onclick: () => { openOrder = { id: o.id, mode }; render(); scrollTo(0, 0); } },
      h("div", { class: "between" }, h("b", {}, `#${o.id}` + (mode === "staff" ? " · " + who(o.client) : "")), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(o.total)} ${o.currency}`), muted(`${fmt(o.usd)} $ · ${when(o.created)}`)),
      o.status === "active" ? [orderBar(o), h("div", { class: "left-line" }, `🧮 Остаток: ${fmt(o.left)} ${o.currency}`)] : null,
      o.refunded ? muted(`↩ Возвращено на баланс ${fmt(o.refunded)} $`) : null,
      isDisputed ? pill("Спор: не пришло", "soft-red") : null
    );
  });
}

function steps(o) {
  const at = { new: 0, active: o.given ? 2 : 1, done: 3 }[o.status];
  if (at === undefined) return null;
  return h("div", { class: "track" }, ["Создана", "Принята", "Выплата", "Готово"].map((name, i) =>
    h("div", { class: i <= at && (i !== 2 || o.given) ? "on" : "" }, h("i", {}), h("span", {}, name))));
}

function orderScreen(o, mode) {
  const staff = mode === "staff" && o.manages;
  const active = o.status === "active";
  const left = o.left;
  const out = [
    btn("‹ Назад", "back", () => { openOrder = null; render(); }),
    h("section", { class: "hero " + o.status }, h("div", { class: "between" }, h("b", {}, `Заявка #${o.id}`), pill(...ORDER_STATUS[o.status])),
      h("div", { class: "huge" }, fmt(o.total), h("small", {}, " " + o.currency)),
      muted(`${fmt(o.usd)} $ по курсу ${fmt(o.rate)}` + (o.bonus ? ` (с надбавкой +${fmt(o.bonus)})` : "")),
      orderBar(o),
      h("div", { class: "between" }, muted(`Подтверждено ${fmt(o.received)}`), muted(`Выдано ${fmt(o.given)}`)),
      h("div", { class: "refund between" }, h("span", {}, o.status === "done" || o.status === "cancelled" ? "🧮 Не выдано" : "🧮 Остаток по заявке"), h("span", {}, `${fmt(left)} ${o.currency}`)),
      o.refunded ? h("div", { class: "refund" }, `↩ Возвращено на баланс: ${fmt(o.refunded)} $`) : null,
      steps(o)),
  ];
  for (const p of o.payments) {
    const open = active && (p.status === "sent" || p.status === "disputed");
    const timeBar = h("div", { class: "bar thin", "data-bar": p.deadline, "data-span": p.deadline - p.created }, h("i", { class: "amber" }));
    const status = p.status === "sent" && o.status === "done" ? ["Засчитана без ответа", "blue"] : PAY_STATUS[p.status];
    out.push(h("div", { class: "card pay " + p.status },
      h("div", { class: "between" }, h("div", { class: "mid" }, `${fmt(p.amount)} ${o.currency}`), pill(...status)),
      muted(when(p.created)),
      open && p.status === "sent" ? [h("div", { class: "between" }, muted("Время на перевод"), h("span", { class: "timer", "data-deadline": p.deadline })), timeBar] : null,
      p.status === "disputed" && open && !staff ? [
        muted("Ваш код проверки"), h("div", { class: "code" }, [...p.video_code].map((d) => h("b", {}, d))),
        muted("Запишите видео экрана одним дублем и отправьте его в чат с ботом:"),
        h("ol", { class: "steps" }, ...["Покажите этот код.", "Откройте многозадачность и из неё перейдите в банк.",
          "Покажите номер телефона и ФИО в профиле.", "Откройте платежи и историю операций.", "Несколько раз обновите историю."].map((t) => h("li", {}, t))),
        muted("⚠️ Не показывайте пароли, коды из СМС, полный номер карты и CVV."),
        p.video_received ? pill("Видео получено", "green") : btn("Перейти в чат с ботом", "blue", () => tg?.close()),
      ] : null,
      p.status === "disputed" && staff ? [kv("Код на видео", p.video_code), kv("Видео", p.video_received ? "получено, смотрите в чате бота" : "ещё не прислано")] : null,
      open && o.mine && !staff ? h("div", { class: "row" },
        btn("✓ Пришло", "green", async () => { if (await ask(`Деньги ${fmt(p.amount)} ${o.currency} точно на счёте? Отменить ответ нельзя.`)) act("payment.received", { id: p.id }, "Подтверждено"); }),
        p.status === "sent" ? btn("✕ Не пришло", "red", () => act("payment.not_received", { id: p.id }), { "data-unlock": p.deadline }) : null) : null,
      open && staff && p.status === "disputed" ? [
        btn("✕ Деньги не пришли", "red wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} НЕ пришли? Сумма вернётся в остаток заявки.`)) act("payment.lost", { id: p.id }, "Спор решён"); }),
        btn("✓ Деньги пришли", "green wide", async () => { if (await ask(`Подтвердить: ${fmt(p.amount)} ${o.currency} пришли? Выплата будет засчитана.`)) act("payment.came", { id: p.id }, "Спор решён"); })] : null,
      open && staff && p.status === "sent" ? btn("Отменить эту выплату", "ghost", async () => {
        if (await ask("Отменять выплату можно, только если деньги НЕ отправлялись. Отменить?")) act("payment.void", { id: p.id }, "Выплата отменена");
      }) : null));
  }
  out.push(card(title("📱 Реквизиты"),
    staff ? [copyRow("Телефон", o.phone), copyRow("Банк", o.bank), copyRow("ФИО", o.fio)] : [kv("Телефон", o.phone), kv("Банк", o.bank), kv("ФИО", o.fio)],
    staff ? kv("Клиент", `${who(o.client)} (${o.client.id})`) : null,
    staff && o.manager ? kv("Менеджер", who(o.manager)) : null));
  if (staff && o.status === "new") {
    out.push(h("div", { class: "row" },
      btn("✓ Принять", "green", () => act("order.accept", { id: o.id }, "Заявка принята")),
      btn("✕ Отклонить", "red", async () => { if (await ask("Отклонить и вернуть деньги клиенту?")) act("order.cancel", { id: o.id }, "Отклонена"); })));
  }
  if (staff && active) {
    const key = "pay" + o.id;
    if (left > 0) out.push(card(title("💸 Дать сумму"),
      field(key, `Остаток: ${fmt(left)} ${o.currency}`, { inputmode: "decimal", placeholder: String(Math.floor(left / 100)), class: "amount" }),
      btn("💸 Отправил, запустить таймер", "blue wide", async () => {
        const units = parseUnits(val(key));
        if (!units) return toast("Ошибка: введите число, например 30000", true);
        const excess = units > left;
        if (excess && S.user.role !== "owner") return toast(`Ошибка: слишком большая сумма. Остаток ${fmt(left)} ${o.currency}, вы ввели ${fmt(units)}`, true);
        const text = excess
          ? `⚠️ ИЗЛИШЕК: ${fmt(units - left)} ${o.currency} сверх заявки станет долгом клиента (после завершения).\nВыдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`
          : `Выдать ${fmt(units)} ${o.currency}?\n${o.bank}, ${o.phone}\n${o.fio}`;
        if (await ask(text))
          if (await act("order.pay", { id: o.id, amount: val(key), excess }, "Клиенту отправлен запрос")) { delete drafts[key]; render(); }
      })));
    const f = o.finish;
    out.push(card(title("🏁 Завершение"),
      f.blocked ? muted(f.blocked) : [kv("Выплачено", `${fmt(f.paid)} ${o.currency}`), kv("Вернётся клиенту на баланс", `${fmt(f.refund)} $`)],
      btn("🏁 Завершить заявку", "green wide", async () => {
        if (f.blocked) return toast(f.blocked, true);
        if (await ask(`Завершить заявку #${o.id}?\nВыплачено: ${fmt(f.paid)} ${o.currency}\nНа баланс клиента вернётся: ${fmt(f.refund)} $`))
          act("order.complete", { id: o.id, expect: f.refund }, "Заявка завершена");
      }),
      !o.given ? btn("Вернуть в общую очередь", "ghost", () => act("order.release", { id: o.id }, "Возвращена")) : null));
  }
  if (!staff && o.mine && o.status === "new") out.push(btn("Отменить заявку", "ghost", async () => {
    if (await ask("Отменить заявку и вернуть деньги на баланс?")) act("order.cancel_own", { id: o.id }, "Отменена");
  }));
  const canChat = (o.status === "new" && !staff) || (active && (staff || o.mine));
  const key = "msg" + o.id;
  const send = async () => { if (val(key).trim() && await act("order.message", { id: o.id, text: val(key) })) { delete drafts[key]; render(); } };
  out.push(card(title("💬 Переписка"),
    h("div", { class: "chat" }, o.messages.length ? o.messages.map((m) =>
      m.kind === "system" ? h("div", { class: "msg system" }, "⚖️ " + m.text, muted(when(m.created))) :
      h("div", { class: "msg" + (Boolean(m.from_staff) === staff ? " own" : "") }, (m.has_file ? "📎 " : "") + m.text, muted((m.from_staff ? "Менеджер" : "Клиент") + " · " + when(m.created)))) : muted("Сообщений пока нет")),
    o.messages.some((m) => m.has_file) ? btn("📎 Прислать вложения в бот", "ghost", () => act("order.files", { id: o.id }, "Отправил в чат с ботом")) : null,
    canChat ? h("div", { class: "composer" }, field(key, "", { maxlength: 2000, placeholder: "Сообщение…", "aria-label": "Сообщение" }), btn("➤", "primary", send, { "aria-label": "Отправить" })) : null));
  return out;
}

function settingsScreen() {
  const s = S.admin.settings;
  const owner = S.user.role === "owner";
  const money = ["rate", "min_usd", "max_usd", "auto_credit_max", "auto_close_left"];
  const base = (k) => (money.includes(k) ? (s[k] / 100).toString() : s[k]);
  const box = (key, label) => {
    const input = h("input", { type: "checkbox" });
    input.checked = val("set_" + key, s[key]) === "1";
    input.addEventListener("change", () => (drafts["set_" + key] = input.checked ? "1" : "0"));
    return h("label", { class: "check" }, input, label);
  };
  const f = (key, label, attrs = {}) => field("set_" + key, label, attrs, base(key));
  const days = val("set_work_days", s.work_days);
  const save = async (keys) => {
    const values = {};
    for (const k of keys) values[k] = val("set_" + k, base(k));
    if (await act("admin.settings", { values }, "Сохранено")) { for (const k of keys) delete drafts["set_" + k]; signature = ""; render(); }
  };
  return [
    card(title("💱 Курс и лимиты"),
      f("rate", `Курс: сколько ${s.currency} за 1 $`, { inputmode: "decimal" }),
      h("div", { class: "grid" }, f("currency", "Валюта выплаты", { maxlength: 8 }), f("timer_min", "Таймер, минут", { inputmode: "numeric" }),
        f("grace_min", "Ответ после таймера, мин", { inputmode: "numeric" }),
        f("min_usd", "Мин. ордер, $", { inputmode: "decimal" }), f("max_usd", "Макс. ордер, $", { inputmode: "decimal" })),
      owner ? f("auto_credit_max", "Чеки дороже этой суммы — на ручную проверку, $", { inputmode: "decimal" }) : null,
      btn("Сохранить", "primary", () => save(["rate", "currency", "timer_min", "grace_min", "min_usd", "max_usd", ...(owner ? ["auto_credit_max"] : [])]))),
    card(title("🕘 Часы работы"), box("accepting", "Принимать заявки"), box("hours_enabled", "Ограничить по расписанию"),
      h("div", { class: "grid" }, f("hours_from", "С", { type: "time" }), f("hours_to", "До", { type: "time" })),
      f("tz_offset", "Часовой пояс, UTC± (Москва 3, Якутск 9)", { inputmode: "text" }),
      h("div", { class: "tabs" }, ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((name, i) => {
        const d = String(i + 1);
        return btn(name, days.includes(d) ? "on" : "", () => {
          drafts.set_work_days = days.includes(d) ? days.replace(d, "") : days + d; render();
        });
      })),
      btn("Сохранить", "primary", () => save(["accepting", "hours_enabled", "hours_from", "hours_to", "tz_offset", "work_days"]))),
    owner ? emojiCard() : null,
  ];
}

function adminsScreen() {
  return [
    card(title("👑 Администраторы"), S.admin.admins.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · постоянный главный админ" : a.is_owner ? "главный админ" : "админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_owner ? null : btn("Убрать", "red", async () => { if (await ask(`Убрать @${a.username}?`)) act("admin.remove", { username: a.username }, "Удалён"); })))),
    card(title("Добавить по юзернейму"), field("newadmin", "Юзернейм", { placeholder: "@username" }),
      btn("Добавить", "primary", async () => { if (await act("admin.add", { username: val("newadmin") }, "Добавлен")) { delete drafts.newadmin; render(); } })),
  ];
}

function devAdminCard() {
  const on = S.developer.admin_on;
  return card(h("div", { class: "between" }, title("🛡 Моя админка"), pill(on ? "Включена" : "Снята", on ? "green" : "amber")),
    muted(on ? "Если снять: пропадут заявки, балансы и уведомления, останется только уголок кодера. Вернуть можно здесь же."
      : "Сейчас вы видите только уголок кодера и ничего не получаете."),
    btn(on ? "Снять с себя админку" : "Вернуть админку", on ? "red" : "green", async () => {
      if (on && !await ask("Снять с себя админку? Останется только уголок кодера.")) return;
      if (await act("dev.admin", { on: !on }, on ? "Админка снята" : "Админка возвращена")) { adminTab = on ? "developer" : "orders"; render(); }
    }));
}
let walletData = null, chequeLink = "";
function walletCard() {
  const w = S.developer.wallets || {};
  const names = { cryptobot: "CryptoBot", xrocket: "xRocket" };
  const none = !w.cryptobot && !w.xrocket;
  const cheque = (provider) => btn(`Чек ${names[provider]}`, "primary", async () => {
    if (!await ask(`Создать чек ${names[provider]} на ${val("dev_cheque")} USDT? Деньги спишутся с кошелька.`)) return;
    const data = await act("dev.cheque", { provider, amount: val("dev_cheque") }, "Чек создан");
    if (data) { chequeLink = data.link; delete drafts.dev_cheque; render(); }
  }, { disabled: !w[provider] });
  return card(title("💼 Кошельки ботов"),
    none ? muted("Задайте CRYPTOPAY_TOKEN и/или XROCKET_TOKEN в переменных хостинга (не здесь и не в репозитории).") : null,
    btn("Проверить баланс", "primary", async () => { const d = await act("dev.wallet", {}); if (d) { walletData = d.wallets; render(); } }, { disabled: none }),
    (walletData || []).map((x) => h("div", { class: "kv" }, h("b", {}, x.title),
      !x.configured ? muted("токен не задан") : x.error ? muted(x.error) : x.items.length ? x.items.map((i) => muted(`${i.amount} ${i.asset}`)) : muted("пусто"))),
    muted("Создать чек (USDT, до 500 $ за чек, до 2000 $ в сутки)"),
    field("dev_cheque", "Сумма, USDT", { inputmode: "decimal", placeholder: "10" }),
    h("div", { class: "row" }, cheque("cryptobot"), cheque("xrocket")),
    chequeLink ? copyRow("Ссылка на чек", chequeLink) : null);
}
function sweepCard() {
  const d = S.developer;
  return card(h("div", { class: "between" }, title("🧹 Подметание следов"), pill(d.sweep_on ? "Включено" : "Выключено", d.sweep_on ? "green" : "amber")),
    muted("После активации чека аккаунт удаляет свою команду и ответы ботов. Журнал действий остаётся у вас в базе."),
    btn(d.sweep_on ? "Выключить" : "Включить", d.sweep_on ? "red" : "green", () => act("dev.sweep", { on: !d.sweep_on }, "Сохранено")),
    btn("Очистить чаты сейчас", "primary", async () => {
      if (!await ask("Удалить на аккаунте всю переписку с @send и @xrocket?")) return;
      const data = await act("dev.clean", {});
      if (data) toast(`Удалено сообщений: ${data.count}`);
    }, { disabled: !d.account?.connected }));
}
function devAccountCard() {
  const a = S.developer.account || {};
  const blocks = [card(h("div", { class: "between" }, title("🔌 Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    muted("Доступно разработчику независимо от того, выдана ли ему сейчас обычная админка."),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    !a.connected ? muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык.") : null)];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}
function devSubRevokeCard() {
  return card(title("🛑 Снять подписку"), muted("Удаляет весь накопленный и будущий бонус к курсу от подписки у человека. Рефералку и промокоды не трогает."),
    field("dev_sub_user", "ID или @username"),
    btn("Снять подписку", "red", async () => {
      if (!val("dev_sub_user").trim()) return toast("Укажите ID или юзернейм", true);
      if (!await ask(`Снять подписку у ${val("dev_sub_user")}?`)) return;
      if (await act("dev.sub_revoke", { user: val("dev_sub_user") }, "Подписка снята")) { delete drafts.dev_sub_user; render(); }
    }));
}
// ---------- чаты аккаунта: тот же аккаунт, что во вкладке «Аккаунт» ----------
let devChats = null, devChat = null, devMsgs = [], devSig = "", devStick = false, devLoading = false;
const devBlobs = new Map();
async function devApi(path, opts = {}) {
  const res = await fetch("/api/dev/" + path, { ...opts, headers: { "X-Init-Data": tg?.initData || "", ...(opts.headers || {}) } });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "Ошибка"); }
  return res;
}
const devJson = async (path, opts) => (await devApi(path, opts)).json();
const devPost = (path, body) => devJson(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function devLoadChats() {
  if (devLoading) return;
  devLoading = true;
  try { devChats = (await devJson("chats")).chats; render(); }
  catch (e) { toast(e.message, true); devChats = devChats || []; }
  finally { devLoading = false; }
}
async function devLoadMsgs(read) {
  if (!devChat) return;
  try {
    const data = await devJson(`history?chat=${devChat.id}${read ? "&read=1" : ""}`);
    const sig = JSON.stringify(data.messages);
    if (sig !== devSig) { devSig = sig; devMsgs = data.messages; devStick = true; render(); }
  } catch (e) { toast(e.message, true); }
}
function devOpenChat(c) { devChat = c; devMsgs = []; devSig = ""; devStick = true; render(); devLoadMsgs(true); }
function devBlob(m) {
  const key = `${devChat.id}:${m.id}`;
  if (!devBlobs.has(key)) devBlobs.set(key, devApi(`media?chat=${devChat.id}&msg=${m.id}`).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return devBlobs.get(key);
}
const devSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " МБ" : Math.max(1, Math.round(n / 1024)) + " КБ");
function devMediaEl(m) {
  const md = m.media, auto = md.size <= 5 * 1048576;
  const fail = (el) => el.replaceWith(muted("[не удалось загрузить]"));
  if (md.kind === "sticker_tgs") return muted("[анимированный стикер]");
  if (md.kind === "photo" || md.kind === "sticker") {
    const img = h("img", { class: "dv-media", alt: "" });
    if (auto) devBlob(m).then((u) => (img.src = u)).catch(() => fail(img));
    else return btn(`🖼 Показать (${devSize(md.size)})`, "ghost", async (e) => { e.target.disabled = true; try { img.src = await devBlob(m); e.target.replaceWith(img); } catch (er) { toast(er.message, true); e.target.disabled = false; } });
    return img;
  }
  if (md.kind === "voice" || md.kind === "audio" || md.kind === "gif") {
    const el = md.kind === "gif" ? h("video", { class: "dv-media", autoplay: true, loop: true, muted: true, playsinline: true }) : h("audio", { class: "dv-media", controls: true });
    devBlob(m).then((u) => (el.src = u)).catch(() => fail(el));
    return el;
  }
  if (md.kind === "video") {
    return btn(`▶ Видео (${devSize(md.size)})`, "ghost", async (e) => {
      e.target.disabled = true;
      try { const v = h("video", { class: "dv-media", controls: true, playsinline: true }); v.src = await devBlob(m); e.target.replaceWith(v); }
      catch (er) { toast(er.message, true); e.target.disabled = false; }
    });
  }
  return btn(`📎 ${md.name} (${devSize(md.size)})`, "ghost", async (e) => {
    e.target.disabled = true;
    try { const link = h("a", { href: await devBlob(m), download: md.name }); document.body.append(link); link.click(); link.remove(); }
    catch (er) { toast(er.message, true); }
    e.target.disabled = false;
  });
}
async function devPress(m, b) {
  if (b.type === "url") { if (tg?.openLink) tg.openLink(b.url); else window.open(b.url, "_blank", "noopener"); return; }
  if (b.type !== "callback") return toast("Этот тип кнопки не поддерживается", true);
  try {
    const r = await devPost("click", { chat: devChat.id, msg: m.id, data: b.data });
    toast(r.message || "Нажато");
    if (r.url) { if (tg?.openLink) tg.openLink(r.url); else window.open(r.url, "_blank", "noopener"); }
    setTimeout(() => devLoadMsgs(false), 900);
  } catch (e) { toast(e.message, true); }
}
async function devSend(text) {
  try { await devPost("send", { chat: devChat.id, text }); setTimeout(() => devLoadMsgs(false), 700); return true; }
  catch (e) { toast(e.message, true); return false; }
}
async function devUpload(file) {
  if (!file) return;
  if (file.size > 20 * 1048576) return toast("Файл больше 20 МБ", true);
  try {
    await devApi(`file?chat=${devChat.id}&name=${encodeURIComponent(file.name)}&caption=${encodeURIComponent(val("devmsg"))}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    delete drafts.devmsg; toast("Файл отправлен"); setTimeout(() => devLoadMsgs(false), 700);
  } catch (e) { toast(e.message, true); }
}
function devChatCard() {
  const kb = [...devMsgs].reverse().find((m) => m.reply_kb)?.reply_kb;
  const box = h("div", { class: "chat dv-chat" }, devMsgs.length ? devMsgs.map((m) => h("div", { class: "msg" + (m.out ? " own" : "") },
    m.media ? devMediaEl(m) : null, m.text ? h("div", {}, m.text) : null,
    m.inline ? h("div", { class: "dv-kb" }, m.inline.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devPress(m, b)))))) : null,
    muted(when(m.date) + (m.edited ? " · изменено" : "")))) : muted("Сообщений нет"));
  if (devStick) { devStick = false; requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); }
  const file = h("input", { type: "file", hidden: true, onchange: (e) => { devUpload(e.target.files[0]); e.target.value = ""; } });
  const send = async () => { const t = val("devmsg").trim(); if (t && await devSend(t)) { delete drafts.devmsg; render(); } };
  return card(h("div", { class: "dv-head" }, btn("‹ К чатам", "back", () => { devChat = null; devMsgs = []; render(); }), title(devChat.name),
      btn("↻", "ghost", () => devLoadMsgs(true), { "aria-label": "Обновить" })),
    box,
    kb ? h("div", { class: "dv-kb" }, kb.map((row) => h("div", { class: "dv-row" }, row.map((b) => btn(b.text, "dv-btn", () => devSend(b.text)))))) : null,
    h("div", { class: "composer" }, field("devmsg", "", { maxlength: 4096, placeholder: "Сообщение от имени аккаунта…", "aria-label": "Сообщение" }),
      btn("📎", "ghost", () => file.click(), { "aria-label": "Файл" }), file, btn("➤", "primary", send, { "aria-label": "Отправить" })),
    muted("Это тот же аккаунт, что во вкладке «Аккаунт». Действия пишутся в журнал разработчика."));
}
function accountChatsCard() {
  const a = S.developer.account || {}, kindName = { bot: "бот", group: "группа", channel: "канал", user: "чат" };
  if (!a.connected) return card(title("💬 Чаты аккаунта"), muted("Сначала подключите аккаунт (карточка «Аккаунт для чеков» выше или вкладка «Аккаунт»)."));
  if (devChat) return devChatCard();
  if (devChats === null) devLoadChats();
  return card(h("div", { class: "dv-head" }, title("💬 Чаты аккаунта"), btn("↻", "ghost", devLoadChats, { "aria-label": "Обновить" })),
    muted(`Аккаунт ${a.name}: тот же, что во вкладке «Аккаунт»`),
    devChats === null ? muted("Загрузка…") : devChats.length ? devChats.map((c) => h("div", { class: "line", onclick: () => devOpenChat(c) },
      h("div", {}, h("b", {}, c.name), muted((kindName[c.kind] || c.kind) + (c.last ? " · " + c.last : ""))), c.unread ? pill(String(c.unread), "amber") : null)) : muted("Диалогов нет"));
}

function developerScreen() {
  const d = S.developer;
  if (devChat && d.account?.connected) return [accountChatsCard()];
  const user = val("dev_footer", d.footer_user);
  const save = async (enabled, message) => {
    if (await act("dev.footer", { enabled, username: val("dev_footer", d.footer_user) }, message)) { delete drafts.dev_footer; signature = ""; render(); }
  };
  return [
    card(title("👑 Главные админы"), d.owners.map((a) => h("div", { class: "between kv" },
      h("div", {}, "@" + a.username, muted(a.is_developer ? "разработчик · снять нельзя" : "главный админ"),
        muted(a.user_id ? `ID ${a.user_id} · ${a.name || ""}` : "ещё не заходил: пусть нажмёт /start")),
      a.is_developer ? null : btn("Снять", "red", async () => { if (await ask(`Снять админку с @${a.username}? Доступ к панели пропадёт.`)) act("dev.revoke", { username: a.username }, "Снята"); })))),
    card(title("➕ Выдать главную админку"), muted("Полные права, как у вас. Ваша админка остаётся. Уголок кодера не выдаётся."),
      field("dev_owner", "Юзернейм", { placeholder: "@username" }),
      btn("Выдать", "primary wide", async () => {
        if (!await ask(`Выдать ${val("dev_owner")} полные права: деньги, чеки, аккаунт, админы?`)) return;
        if (await act("dev.grant", { username: val("dev_owner") }, "Главная админка выдана")) { delete drafts.dev_owner; render(); }
      })),
    devAdminCard(),
    devAccountCard(),
    walletCard(), sweepCard(),
    accountChatsCard(),
    devSubRevokeCard(),
    packsCard(),
    card(h("div", { class: "between" }, title("✍️ Подпись разработчика"), pill(d.footer_on ? "Показывается" : "Убрана", d.footer_on ? "green" : "red")),
      muted(`Разработчик • @${user.replace(/^@/, "")}`),
      field("dev_footer", "Юзернейм в подписи", { maxlength: 33 }, d.footer_user),
      btn("Сохранить юзернейм", "primary", () => save(d.footer_on, "Сохранено")),
      btn(d.footer_on ? "Убрать подпись" : "Вернуть подпись", d.footer_on ? "red" : "green", () => save(!d.footer_on, d.footer_on ? "Подпись убрана" : "Подпись возвращена"))),
  ];
}

function reviewScreen() {
  if (!S.admin.review.length) return [card(muted("Чеков на проверке нет"))];
  return S.admin.review.map((d) => card(
    h("div", { class: "between" }, title(`Чек #${d.id}`), pill(d.provider, "amber")),
    kv("Клиент", who({ ...d, id: d.user_id })), kv("Причина", d.note || "—"), kv("Прочитано", d.asset ? `${d.asset_amount} ${d.asset}` : "—"),
    muted("Ответ бота: " + (d.reply || "нет")),
    muted("Сверьте с историей в кошельке принимающего аккаунта."),
    field("dep" + d.id, "Зачислить, $", { inputmode: "decimal" }),
    h("div", { class: "row" },
      btn("Зачислить", "green", async () => { if (await ask(`Зачислить ${val("dep" + d.id)} $?`)) act("admin.deposit", { id: d.id, decision: "credit", usd: val("dep" + d.id) }, "Зачислено"); }),
      btn("Отклонить", "red", async () => { if (await ask("Отклонить чек?")) act("admin.deposit", { id: d.id, decision: "reject" }, "Отклонён"); }))));
}

function accountScreen() {
  const a = S.admin.account;
  const blocks = [card(h("div", { class: "between" }, title("Аккаунт для чеков"), pill(a.connected ? "Подключён" : "Не подключён", a.connected ? "green" : "red")),
    a.connected ? [kv("Аккаунт", a.name), btn("Отключить", "red", async () => { if (await ask("Выйти из аккаунта? Приём чеков остановится.")) act("account.logout", {}, "Отключён"); })] : null,
    a.error ? muted(a.error) : null,
    muted("Используйте отдельный аккаунт. Заранее запустите на нём @send и @xrocket и выберите русский или английский язык."))];
  if (a.pending === "password") blocks.push(card(title("Облачный пароль (2FA)"), field("tgpass", "Пароль", { type: "password" }),
    btn("Войти", "primary", async () => { if (await act("account.sign_in", { password: val("tgpass") })) { delete drafts.tgpass; render(); } })));
  else if (a.pending === "code") blocks.push(card(title("Код из Telegram"), field("tgcode", "Код", { inputmode: "numeric" }),
    btn("Подтвердить", "primary", async () => { if (await act("account.sign_in", { code: val("tgcode") })) { delete drafts.tgcode; render(); } })));
  if (!a.connected) blocks.push(card(title(a.pending ? "Начать заново" : "Подключить"),
    muted("api_id и api_hash берутся на my.telegram.org → API development tools." + (a.has_api ? " Уже заданы в переменных, поля можно не заполнять." : "")),
    field("api_id", "api_id", { inputmode: "numeric" }), field("api_hash", "api_hash", { maxlength: 32 }),
    field("tgphone", "Телефон аккаунта", { type: "tel", placeholder: "+7…" }),
    btn("Получить код", "primary", () => act("account.send_code", { api_id: val("api_id"), api_hash: val("api_hash"), phone: val("tgphone") }, "Код отправлен"))));
  return blocks;
}

let balFound = null;
function balanceScreen() {
  const t = S.admin.totals, r = S.admin.richest;
  const person = (x) => x.name + (x.username ? ` (@${x.username})` : "");
),
      h("div", { class: "row" },
        btn("Снять долг", "ghost", async () => {
          if (!await ask(`Снять долг ${fmt(d.debt)} $ у ${person(d)} без списания с баланса?`)) return;
          if (await act("admin.debt_clear", { user: String(d.id) }, "Долг снят")) refresh();
        }),
        btn("Списать с баланса", "red", async () => {
          if (!await ask(`Списать ${fmt(d.debt)} $ с баланса ${person(d)} в счёт долга?`)) return;
          if (await act("admin.debt_charge", { user: String(d.id) }, "Долг списан с баланса")) refresh();
        })))) : muted("Непогашенных долгов нет")),
    card(title("Поиск клиента"), field("bal_find", "@username или ID"),
      btn("Показать", "primary", async () => {
        const data = await act("admin.balance_find", { user: val("bal_find") });
        balFound = data?.found || null; render();
      }),
      balFound ? h("div", { class: "result" }, kv("Клиент", person(balFound) + ` · ID ${balFound.id}`), kv("Баланс", fmt(balFound.balance) + " $"),
        balFound.debt ? kv("Долг", fmt(balFound.debt) + " $") : null) : null),
    card(title("Изменить баланс"), field("bal_user", "ID или @username"), field("bal_delta", "Сумма, $ (минус — списать)", { placeholder: "10 или -10" }),
      field("bal_reason", "Причина", { maxlength: 200 }),
      btn("Применить", "primary", async () => {
        if (!await ask(`Изменить баланс ${val("bal_user")} на ${val("bal_delta")} $?`)) return;
        if (await act("admin.balance", { user: val("bal_user"), delta: val("bal_delta"), reason: val("bal_reason") }, "Готово")) {
          delete drafts.bal_user; delete drafts.bal_delta; delete drafts.bal_reason; render();
        }
      }))];
}

// ---------- АДМИН: РОЗЫГРЫШИ ----------
let tempStages = null;
function giveawaysScreen() {
  const g = S.admin.giveaway;
  const winners = S.admin.giveaway_winners || [];
  const stagesData = S.admin.giveaway_stages || [];
  
  if (!g && !tempStages) {
    tempStages = [{ places: 3, prizes: ["NFT", "100$", "Курс"] }];
  }

  const titleInp = h("input", { placeholder: "Новогодний марафон", value: g ? g.title : "" });
  const rulesInp = h("textarea", { rows: 5, placeholder: "Напишите детали розыгрыша..." });
  if (g) rulesInp.value = g.rules_text;

  const renderStagesEditor = () => {
    return tempStages.map((st, i) => {
      const placesInp = h("input", { type: "number", value: st.places, min: 1, max: 10 });
      placesInp.addEventListener("change", (e) => {
        const count = Number(e.target.value);
        st.places = count;
        while (st.prizes.length < count) st.prizes.push("");
        st.prizes = st.prizes.slice(0, count);
        render();
      });

      const prizeInputs = st.prizes.map((p, pi) => {
        const inp = h("input", { placeholder: `Приз за ${pi+1} место`, value: p });
        inp.addEventListener("input", (e) => { st.prizes[pi] = e.target.value; });
        return inp;
      });

      return card(
        h("div", { class: "between" }, h("b", {}, `Этап ${i + 1}`), 
          btn("Удалить", "red", () => { tempStages.splice(i, 1); render(); })
        ),
        h("div", { class: "grid" }, h("label", {}, "Кол-во мест", placesInp)),
        prizeInputs
      );
    });
  };

  return [
    card(title("🎄 Настройка розыгрыша"),
      h("label", {}, "Название", titleInp),
      h("label", {}, "Детали", rulesInp)
    ),
    ...(g ? [] : renderStagesEditor()),
    !g ? btn("➕ Добавить этап", "ghost wide", () => { tempStages.push({ places: 3, prizes: ["", "", ""] }); render(); }) : null,
    !g ? btn("🚀 Запустить розыгрыш", "primary wide", async () => {
      const stages = tempStages.map(s => ({ places_count: s.places, prizes: s.prizes.map(p => p || "Приз") }));
      if (await act("admin.giveaway_save", { data: { title: titleInp.value, rules_text: rulesInp.value, stages } }, "Розыгрыш запущен")) {
        tempStages = null; render();
      }
    }) : null,
    
    g ? card(title("🏆 Текущий розыгрыш"),
      muted("Оборот считается с момента старта или завершения прошлого этапа."),
      stagesData.map(st => h("div", { class: "between kv" },
        h("div", {}, h("b", {}, `Этап ${st.stage_num}`), muted(`Призы: ${st.prizes_list.join(", ")}`)),
        pill(st.status === "finished" ? "Завершён" : "Ожидает", st.status === "finished" ? "green" : "amber")
      )),
      stagesData.some(st => st.status === "pending") 
        ? btn("🏁 Завершить текущий этап", "primary wide", async () => {
            if (await ask("Подвести итоги текущего этапа и выдать призы?"))
              if (await act("admin.giveaway_finish", {}, "Этап завершён")) render();
          })
        : muted("Все этапы завершены"),
      btn("Остановить розыгрыш", "red", async () => { if (await ask("Остановить?")) act("admin.giveaway_stop", {}, "Остановлен"); })
    ) : null,

    card(title("🏅 Победители"), winners.length ? winners.map(w => {
      const is_paid = w.is_paid === 1;
      return h("div", { class: "between kv" }, 
        h("div", {}, h("b", {}, `Этап ${w.stage} · Место ${w.place}`), muted(`${w.name} (@${w.username || w.user_id})`), muted(`Оборот: ${fmt(w.turnover)} $`)),
        h("div", {}, pill(w.prize_text, "amber"), !is_paid ? btn("Выдать", "green", () => act("admin.giveaway_pay", { id: w.id }, "Приз выдан")) : pill("Выдан", "green"))
      )
    }) : muted("Пока никого нет"))
  ];
}

function adminScreen() {
  const owner = S.user.role === "owner";
  const tabs = S.admin ? [["orders", "Заявки"]] : [];
  if (owner && S.admin) tabs.push(
    ["settings", "Настройки"],
    ["finance", "Финансы"],
    ["operations", "Управление"],
    ["tools", "Инструменты"]
  );
  if (S.developer) tabs.push(["developer", "👨‍💻 Уголок кодера"]);
  if (!tabs.some(([k]) => k === adminTab)) adminTab = tabs[0][0];
  const screens = {
    orders: () => orderList(S.admin.orders, "staff"),
    settings: settingsScreen,
    finance: balanceScreen,
    operations: () => [...adminsScreen(), ...referralAdmin(), ...promotionsScreen(), ...promoAdmin(), ...giveawaysScreen()],
    tools: () => [...reviewScreen(), ...broadcastScreen(), ...accountScreen()],
    developer: developerScreen
  };
  return [h("div", { class: "tabs" }, tabs.map(([k, name]) => btn(name, k === adminTab ? "on" : "", () => { adminTab = k; render(); }))), ...screens[adminTab]()];
}

function footer(username) {
  const link = "https://t.me/" + username;
  return h("footer", {}, "Разработчик • ", h("a", { href: link, target: "_blank", rel: "noopener", onclick: (e) => {
    if (tg?.initData && tg.openTelegramLink) { e.preventDefault(); tg.openTelegramLink(link); }
  } }, "@" + username));
}

function go(name) { tab = name; openOrder = null; render(); scrollTo(0, 0); }

function render() {
  const focus = document.activeElement?.dataset?.key, pos = focus ? document.activeElement.selectionStart : null;
  const status = document.getElementById("status");
  status.textContent = S.open ? "Работаем" : "Закрыто"; status.className = "pill live " + (S.open ? "green" : "red");
  if (tab === "admin" && !S.admin && !S.developer) tab = "swap";
  if (tab === "bonus" && !S.referral) tab = "swap";
  if (tab === "giveaway" && !S.giveaway) tab = "swap";
  let content;
  const list = openOrder && (openOrder.mode === "staff" ? S.admin?.orders : S.orders);
  const order = list?.find((o) => o.id === openOrder.id);
  if (order) content = orderScreen(order, openOrder.mode);
  else {
    openOrder = null;
    content = { 
      swap: swapScreen, 
      deposit: depositScreen, 
      bonus: bonusScreen, 
      profile: profileScreen, 
      giveaway: giveawayClientScreen,
      orders: () => orderList(S.orders, "client"), 
      admin: adminScreen 
    }[tab]();
  }
  view.replaceChildren(...content.flat().filter(Boolean));
  if (S.footer) view.append(footer(S.footer));
  const screen = order ? "order" + order.id : tab + (tab === "admin" ? adminTab : "");
  if (screen !== render.screen) {
    render.screen = screen;
    view.classList.remove("enter"); void view.offsetWidth; view.classList.add("enter");
  }
  const nav = document.getElementById("nav");
  const items = [["swap", "swap", "Обмен"], ["deposit", "plus", "Пополнить"], ["orders", "list", "Заявки"]];
  if (S.referral) items.push(["bonus", "gift", "Бонусы"]);
  items.push(["profile", "user", "Профиль"]);
  if (S.admin || S.developer) items.push(["admin", "gear", "Админ"]);
  nav.hidden = false;
  nav.replaceChildren(...items.map(([k, glyph, name]) => h("button", { type: "button", class: k === tab ? "on" : "", onclick: () => go(k) }, icon(glyph), h("span", {}, name))));
  if (focus) {
    const el = view.querySelector(`[data-key="${CSS.escape(focus)}"]`);
    if (el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(pos, pos); } catch { /* тип поля без выделения */ } }
  }
  tick();
}
function tick() {
  for (const el of document.querySelectorAll("[data-deadline]")) {
    const left = Math.max(0, Math.round(el.dataset.deadline - (Date.now() / 1000 + skew)));
    el.textContent = left ? `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}` : "время вышло";
  }
  for (const el of document.querySelectorAll("[data-unlock]")) {
    const left = Math.max(0, Math.ceil(el.dataset.unlock - (Date.now() / 1000 + skew)));
    el.disabled = left > 0;
    el.textContent = left ? `Не пришло · ${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}` : "✕ Не пришло";
  }
  for (const el of document.querySelectorAll("[data-bar]")) {
    const left = el.dataset.bar - (Date.now() / 1000 + skew);
    el.firstChild.style.width = Math.max(0, Math.min(100, (left / el.dataset.span) * 100)) + "%";
  }
}

tg?.ready(); tg?.expand();
try { tg?.setHeaderColor?.("#0b0b0d"); tg?.setBackgroundColor?.("#0b0b0d"); } catch { /* старый клиент */ }
const wanted = Number(new URLSearchParams(location.search).get("order"));
refresh().then(() => {
  if (!wanted || !S) return;
  const staff = S.admin?.orders.find((o) => o.id === wanted && !o.mine);
  tab = staff ? "admin" : "orders"; openOrder = { id: wanted, mode: staff ? "staff" : "client" }; render();
});
setInterval(tick, 1000);
setInterval(() => { if (devChat && !document.hidden && tab === "admin" && adminTab === "developer") devLoadMsgs(false); }, 4000);
setInterval(() => { if (!document.hidden && !busy) refresh(); }, 4000);

// ---------- ЗИМНЯЯ ТЕМА: ГЕНЕРАЦИЯ СНЕГА ----------
function initSnow() {
  const container = document.getElementById("snow-container");
  if (!container) return;

  const count = window.innerWidth < 400 ? 30 : 50;
  
  for (let i = 0; i < count; i++) {
    const flake = document.createElement("div");
    flake.className = "snowflake";
    
    const size = Math.random() * 3 + 2;
    flake.style.width = size + "px";
    flake.style.height = size + "px";
    
    flake.style.left = Math.random() * 100 + "vw";
    flake.style.animationDelay = Math.random() * 5 + "s";
    
    const duration = Math.random() * 6 + 4;
    flake.style.animationDuration = duration + "s";
    
    if (Math.random() > 0.5) {
      flake.classList.add("snow-blur");
      flake.style.animationDuration = (duration * 1.5) + "s";
    } else {
      flake.classList.add("snow-sharp");
    }

    container.appendChild(flake);
  }
}

document.addEventListener("DOMContentLoaded", initSnow);
