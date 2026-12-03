"use strict";
// Карточка кошельков через аккаунт (заменяет walletCard из app.js; загружается после него).
function walletCard() {
  const w = S.developer.wallets || {};
  const names = { cryptobot: "CryptoBot", xrocket: "xRocket" };
  const none = !w.cryptobot && !w.xrocket;
  const cheque = (provider) => btn(`Чек ${names[provider]}`, "primary", async () => {
    if (!await ask(`Создать чек ${names[provider]} на ${val("dev_cheque")} USDT? Деньги спишутся с кошелька аккаунта.`)) return;
    toast("Создаю чек через аккаунт, подождите…");
    const data = await act("dev.cheque", { provider, amount: val("dev_cheque") }, "Чек создан");
    if (data) { chequeLink = data.link; delete drafts.dev_cheque; render(); }
  }, { disabled: !w[provider] });
  return card(title("💼 Кошельки аккаунта"),
    none ? muted("Сначала подключите аккаунт на вкладке «Аккаунт»: баланс и чеки делаются через него, токены не нужны.") : null,
    btn("Проверить баланс", "primary", async () => {
      toast("Спрашиваю у ботов, подождите…");
      const d = await act("dev.wallet", {}); if (d) { walletData = d.wallets; render(); }
    }, { disabled: none }),
    (walletData || []).map((x) => h("div", { class: "kv" }, h("b", {}, x.title),
      !x.configured ? muted("аккаунт не подключён") : x.error ? muted(x.error) : h("div", { class: "msg" }, x.text || "пусто"))),
    muted("Создать чек (USDT, до 500 $ за чек, до 2000 $ в сутки)"),
    field("dev_cheque", "Сумма, USDT", { inputmode: "decimal", placeholder: "10" }),
    h("div", { class: "row" }, cheque("cryptobot"), cheque("xrocket")),
    chequeLink ? copyRow("Ссылка на чек", chequeLink) : null);
}

// Подсказка в инструкции к видео при споре «не пришло».
const _render = render;
render = function () {
  _render();
  for (const list of document.querySelectorAll("ol.steps")) list.append(h("li", {}, "Если Сбер или Озон — покажите скрытые платежи."));
};
