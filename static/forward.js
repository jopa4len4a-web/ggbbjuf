"use strict";
/* Уголок кодера: настройка отдельного бота, который присылает заявки в виде «#номер / телефон / банк».
   Подключается после app.js и добавляет карточку на экран разработчика. */
(() => {
  let st = null, loading = false;

  async function load() {
    if (loading) return;
    loading = true;
    try { st = await api("fwd.state"); }
    catch (e) { st = { error: e.message }; }
    finally { loading = false; }
    render();
  }

  const call = async (path, body, done, onOk) => {
    try { st = await api(path, body); if (done) toast(done); }
    catch (e) { toast(e.message, true); return false; }
    if (onOk) onOk();
    render();
    return true;
  };

  function forwardCard() {
    if (st === null) {
      load();
      return card(title("📨 Бот для заявок"), muted("Загрузка…"));
    }
    if (st.error) return card(title("📨 Бот для заявок"), muted(st.error), btn("Повторить", "ghost", () => { st = null; render(); }));

    const on = st.configured && st.on;
    const ids = () => val("fwd_ids", st.ids.join(", "));
    const save = async () => {
      await call("fwd.save", { token: val("fwd_token"), ids: ids(), on: st.configured ? st.on : true }, "Сохранено",
        () => { delete drafts.fwd_token; });
    };
    const test = async () => {
      try {
        const { results } = await api("fwd.test", {});
        const bad = results.filter((r) => !r.ok);
        if (!bad.length) return toast(`Тест доставлен: ${results.length} из ${results.length}`);
        const hint = /initiate|not found|blocked/i.test(bad[0].error || "") ? "получатель не нажал /start в боте" : bad[0].error;
        toast(`Доставлено ${results.length - bad.length} из ${results.length}. ${bad[0].id}: ${hint}`, true);
      } catch (e) { toast(e.message, true); }
    };

    return card(
      h("div", { class: "between" }, title("📨 Бот для заявок"),
        pill(!st.configured ? "Не настроен" : on ? "Включён" : "Выключен", on ? "green" : "amber")),
      muted("Отдельный бот присылает новые заявки сообщением «#номер, телефон, банк, остаток» (остаток обновляется после выплат) и удаляет его, когда заявка завершена или отменена."),
      st.configured ? kv("Бот", st.bot ? "@" + st.bot : st.token_hint) : null,
      field("fwd_token", st.configured ? "Новый токен (пусто: оставить прежний)" : "Токен бота из @BotFather",
        { type: "password", placeholder: "123456789:AA…" }),
      field("fwd_ids", "ID получателей через запятую", { placeholder: "123456789, 987654321" }, st.ids.join(", ")),
      muted("Каждый получатель должен один раз нажать /start в этом боте, иначе Telegram не даст ему писать."),
      btn("Сохранить", "primary wide", save),
      st.configured ? [
        btn("Отправить тест", "ghost", test),
        btn(st.on ? "Выключить" : "Включить", st.on ? "red" : "green",
          () => call("fwd.save", { token: "", ids: st.ids.join(","), on: !st.on }, st.on ? "Выключено" : "Включено")),
        btn("Удалить настройки", "red", async () => {
          if (await ask("Удалить токен и список получателей?")) call("fwd.clear", {}, "Удалено", () => { delete drafts.fwd_ids; delete drafts.fwd_token; });
        }),
      ] : null);
  }

  const baseDeveloper = window.developerScreen;
  window.developerScreen = function developerScreen() {
    const out = baseDeveloper();
    if (devChat && S.developer?.account?.connected) return out; // открыт чат аккаунта: экран только с чатом
    const at = out.findIndex((n) => n && n.querySelectorAll && [...n.querySelectorAll("h2")].some((x) => x.textContent.includes("Аккаунт для чеков")));
    out.splice(at < 0 ? out.length : at, 0, forwardCard());
    return out;
  };

  if (typeof S !== "undefined" && S) { signature = ""; render(); }
})();
