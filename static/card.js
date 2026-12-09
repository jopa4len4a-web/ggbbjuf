"use strict";
/* Номер карты рядом с телефоном: необязательное поле в форме обмена, в сохранённых реквизитах и в заявке.
   Подключается после app.js и оборачивает его экраны, сам app.js остаётся прежним. */
(() => {
  const group = (digits) => String(digits || "").replace(/\D/g, "").replace(/(\d{4})(?=\d)/g, "$1 ");
  const hasTitle = (node, text) => Boolean(node && node.querySelectorAll &&
    [...node.querySelectorAll("h2")].some((h2) => h2.textContent.includes(text)));

  // ---------- форма обмена ----------
  const baseSwap = window.swapScreen;
  window.swapScreen = function swapScreen() {
    const out = baseSwap();
    const box = out.find((node) => hasTitle(node, "Куда перевести"));
    const phone = box && box.querySelector('input[data-key="phone"]');
    if (phone) {
      phone.closest("label").after(field("card", "Номер карты (необязательно)", {
        inputmode: "numeric", placeholder: "0000 0000 0000 0000", maxlength: 23,
      }));
    }
    return out;
  };

  window.savedChips = function savedChips() {
    if (!S.requisites?.length) return null;
    return h("div", { class: "saved" }, muted("Сохранённые реквизиты"), S.requisites.map((r) => h("div", { class: "saved-row" },
      btn(`${r.bank} · …${digitsOf(r.phone).slice(-4)}`, "chip", () => {
        drafts.phone = r.phone; drafts.bank = r.bank; drafts.fio = r.fio; drafts.card = r.card || ""; render();
      }),
      btn("✕", "chip", async () => { if (await ask(`Удалить реквизиты ${r.bank}, ${r.fio}?`)) act("req.delete", { id: r.id }, "Удалено"); }))));
  };

  window.createOrder = async function createOrder() {
    const rate = S.settings.rate, usd = parseUnits(val("usd"));
    const total = fmt(Math.floor((usd * rate) / 100));
    const card = digitsOf(val("card"));
    const ok = await ask(`Обменять ${fmt(usd)} $ → ${total} ${S.settings.currency}\n${val("bank")}, ${val("phone")}` +
      (card ? `\nКарта ${group(card)}` : "") + `\n${val("fio")}`);
    if (!ok) return;
    const data = await act("order.create", { usd: val("usd"), phone: val("phone"), bank: val("bank"), fio: val("fio"), card: val("card"), rate, key: requestKey }, "Заявка отправлена");
    const known = (S.requisites || []).some((r) => digitsOf(r.phone) === digitsOf(val("phone"))
      && r.bank.toLowerCase() === val("bank").trim().toLowerCase() && digitsOf(r.card) === card);
    if (data && !known && (S.requisites || []).length < 3 && await ask("Сохранить эти реквизиты для следующего раза?")) {
      await act("req.save", { phone: val("phone"), bank: val("bank"), fio: val("fio"), card: val("card") }, "Реквизиты сохранены");
    }
    if (data) { delete drafts.usd; requestKey = newKey(); tab = "orders"; openOrder = { id: data.order_id, mode: "client" }; render(); }
  };

  // ---------- заявка: строка «Карта» в реквизитах ----------
  const baseOrder = window.orderScreen;
  window.orderScreen = function orderScreen(o, mode) {
    const out = baseOrder(o, mode);
    if (!o.card) return out;
    const box = out.find((node) => hasTitle(node, "Реквизиты"));
    if (!box) return out;
    const staff = mode === "staff" && o.manages;
    const row = staff ? copyRow("Карта", group(o.card)) : kv("Карта", group(o.card));
    const first = box.querySelector(".copy, .kv");
    if (first) first.after(row); else box.append(row);
    return out;
  };

  if (typeof S !== "undefined" && S) { signature = ""; render(); }
})();
