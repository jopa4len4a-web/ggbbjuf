"use strict";
/* Розыгрыши: баннер, экран клиента и раздел админа.
   Подключается после app.js и заменяет его старые версии этих экранов.
   Всё оформление живёт в giveaway.css: CSP приложения запрещает inline-style. */
(() => {
  const MAX_STAGES = 12, FINAL_DEFAULT = 5;

  const medal = (p) => (p === 1 ? "🥇" : p === 2 ? "🥈" : p === 3 ? "🥉" : String(p));
  const tier = (p) => (p === 1 ? "gold" : p === 2 ? "silver" : p === 3 ? "bronze" : "plain");

  const MODES = {
    classic: {
      name: "Обычный", sub: "Призёры могут побеждать на каждом этапе",
      info: "Каждый этап считается отдельно по обороту. Призёры одного этапа могут бороться и в следующих.",
    },
    elim: {
      name: "На выбывание", sub: "Призёр этапа выбывает из следующих",
      info: "Кто занял призовое место на этапе, выбывает: в следующих этапах он не участвует. Каждый этап разыгрывается между оставшимися.",
    },
    final: {
      name: "На выбывание + гранд-финал", sub: "5 этапов: 4 отборочных и финал",
      info: "Призёры отборочных этапов выбывают из них, но все вместе выходят в последний этап, гранд-финал. Он разыгрывается только между ними.",
    },
  };

  const formatLabel = (kind, hasFinal) =>
    kind !== "elimination" ? "🏆 Обычный" : hasFinal ? "🏁 На выбывание + финал" : "🎯 На выбывание";

  const stageName = (num, isFinal) => (isFinal ? "🏆 Гранд-финал" : `Этап ${num}`);

  function timeline(stages, nowNum) {
    return h("div", { class: "gv-track" }, stages.map((st) => {
      const state = st.status === "finished" ? "done" : st.num === nowNum ? "now" : "next";
      return h("div", { class: `gv-step ${state}${st.is_final ? " final" : ""}` },
        h("i", {}, st.is_final ? "🏆" : state === "done" ? "✓" : String(st.num)),
        h("span", {}, st.is_final ? "Финал" : `Этап ${st.num}`));
    }));
  }

  // ---------- баннер на главной ----------
  window.giveawayBanner = function giveawayBanner() {
    const g = S.giveaway;
    if (!g) return null;
    const sub = g.current_stage_final ? "Гранд-финал идёт прямо сейчас"
      : g.stage_now ? `Этап ${g.stage_now} из ${g.stages_total} · жми, чтобы узнать детали`
      : "Розыгрыш завершён · смотри победителей";
    const open = () => go("giveaway");
    return h("div", {
      class: "gv-banner", role: "button", tabindex: "0", onclick: open,
      onkeydown: (e) => { if (e.key === "Enter") open(); },
    },
      h("div", { class: "gv-banner-main" },
        h("div", { class: "gv-banner-title" }, "🎄 " + g.title),
        h("div", { class: "gv-banner-sub" }, sub)),
      h("div", { class: "gv-banner-arrow" }, "›"));
  };

  // ---------- разбор текста «деталей» ----------
  function parseRules(text) {
    const items = [];
    for (const raw of String(text || "").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      if (/^(?:[📜📋📝\s]*)правила\s*:?\s*$/iu.test(line)) continue;
      if (/^(?:[📜📋📝\s]*)детали(?:\s+розыгрыша)?\s*:?\s*$/iu.test(line)) continue;
      if (/^[\p{Extended_Pictographic}\uFE0F\s]+$/u.test(line)) continue;
      // Призом считается только явная запись вида «1 место — NFT».
      const m = line.match(/^(\d+)\s*место\s*[-—–:]\s*(.+)$/i);
      if (m) items.push({ prize: true, place: Number(m[1]), name: m[2].trim() });
      else items.push({ prize: false, text: line });
    }
    return items;
  }

  const prizeRow = (place, name) => h("div", { class: "gv-prize " + tier(place) },
    h("div", { class: "gv-prize-ico" }, place <= 3 ? medal(place) : "🎁"),
    h("div", { class: "gv-prize-body" },
      h("span", { class: "gv-prize-place" }, `${place} место`),
      h("span", { class: "gv-prize-name" }, name)));

  function rulesBlock(items) {
    return items.map((it) => {
      if (it.prize) return prizeRow(it.place, it.name);
      const parts = it.text.split(/(\*\*.*?\*\*)/g).map((p) => (p.startsWith("**") && p.endsWith("**") && p.length > 4 ? h("b", {}, p.slice(2, -2)) : p));
      return h("div", { class: "gv-p" }, ...parts);
    });
  }

  // ---------- статус участника в формате «на выбывание» ----------
  function myStatus(g, cur, qualified) {
    if (g.kind !== "elimination" || !cur) return null;
    if (cur.is_final) {
      return qualified
        ? { cls: "ok", ico: "🏆", head: "Вы в гранд-финале", text: "Вы заняли призовое место на отборочном этапе. Главные призы разыгрываются только между финалистами." }
        : { cls: "out", ico: "🚪", head: "Вы не в гранд-финале", text: "В финал допущены только победители отборочных этапов. Следите за таблицей и ждите следующий розыгрыш." };
    }
    if (qualified) {
      return g.has_final
        ? { cls: "ok", ico: "✅", head: "Вы вышли в гранд-финал", text: "Призёры выбывают из отборочных этапов, но возвращаются на финал. В этом этапе вы не участвуете." }
        : { cls: "out", ico: "🎁", head: "Вы уже получили приз", text: "В розыгрыше на выбывание победитель дальше не участвует. Следующие этапы пройдут без вас." };
    }
    return { cls: "go", ico: "🔥", head: "Вы в игре", text: "Делайте обороты и займите место в зоне призов. Призёры этапа выбывают из следующих." };
  }

  // ---------- экран клиента ----------
  window.giveawayClientScreen = function giveawayClientScreen() {
    const g = S.giveaway;
    if (!g) return [card(muted("Розыгрыш не найден"))];

    const elim = g.kind === "elimination";
    const stages = g.stages || Array.from({ length: g.stages_total || 0 }, (_, i) => ({
      num: i + 1, places: 0, prizes: [], is_final: Boolean(g.has_final) && i + 1 === g.stages_total,
      status: g.stage_now && i + 1 >= g.stage_now ? "pending" : "finished",
    }));
    const cur = stages.find((s) => s.num === g.stage_now) || null;
    const finalNum = g.has_final ? g.stages_total : 0;
    const winners = g.winners || [];
    const qualified = elim && winners.some((w) => w.user_id === S.user.id && w.stage !== finalNum);

    const items = parseRules(g.rules);
    const hasPrizeLines = items.some((i) => i.prize);
    const status = myStatus(g, cur, qualified);

    const how = [];
    if (elim) {
      how.push("Каждый этап: отдельная гонка по обороту.");
      how.push("Заняли призовое место: выбываете, в следующих этапах участвовать нельзя.");
      if (g.has_final) how.push("Все призёры отборочных этапов встречаются в гранд-финале. Он разыгрывается только между ними.");
    }

    const top = g.current_top || [];
    const places = cur && cur.places ? cur.places : 3;
    const board = [];
    top.forEach((u, i) => {
      const place = i + 1, me = u.user_id === S.user.id;
      board.push(h("div", { class: `gv-rank${place <= places ? " prize" : ""}${me ? " me" : ""}` },
        h("b", {}, medal(place)),
        h("span", {}, (u.name || "ID " + u.user_id) + (me ? " (вы)" : ""), muted(`Оборот: ${fmt(u.turnover)} $`)),
        place <= places ? h("em", {}, "🏆") : null));
      if (place === places && top.length > places) board.push(h("div", { class: "gv-cut" }, "зона призов"));
    });

    const groups = [];
    for (const w of winners) {
      let gr = groups.find((x) => x.stage === w.stage);
      if (!gr) { gr = { stage: w.stage, rows: [] }; groups.push(gr); }
      gr.rows.push(w);
    }

    return [
      btn("‹ Назад", "back", () => go("swap")),
      h("section", { class: "gv-hero" },
        h("div", { class: "gv-hero-emoji" }, "🎄"),
        h("div", { class: "gv-hero-title" }, g.title),
        h("div", { class: "gv-chips" },
          pill(formatLabel(g.kind, g.has_final), "gold"),
          cur ? pill(cur.is_final ? "Гранд-финал" : `Этап ${cur.num} из ${g.stages_total}`, "amber") : pill("Завершён", "green")),
        stages.length > 1 ? timeline(stages, g.stage_now) : null),

      status ? h("div", { class: "gv-me " + status.cls },
        h("div", { class: "gv-me-ico" }, status.ico),
        h("div", {}, h("b", {}, status.head), muted(status.text))) : null,

      how.length ? card(title("⚔️ Как это работает"),
        h("div", { class: "gv-points" }, how.map((t, i) => h("div", { class: "gv-point" }, h("b", {}, String(i + 1)), h("span", {}, t))))) : null,

      items.length ? card(title("📋 Детали"), h("div", { class: "gv-rules" }, ...rulesBlock(items))) : null,

      cur && cur.prizes && cur.prizes.length && !hasPrizeLines
        ? card(title(cur.is_final ? "🎁 Призы гранд-финала" : `🎁 Призы этапа ${cur.num}`),
            ...cur.prizes.map((p, i) => prizeRow(i + 1, p)))
        : null,

      card(title(cur ? (cur.is_final ? "🔥 Гранд-финал: таблица" : `🔥 Этап ${cur.num}: битва за призы`) : "🔥 Таблица"),
        cur && elim && !cur.is_final ? muted("Победители прошлых этапов здесь не участвуют.") : null,
        board.length ? board : empty(cur
          ? (cur.is_final ? "Пока никто из финалистов не сделал оборот. Будьте первым!" : "Пока никто не сделал оборот на этом этапе. Будьте первым!")
          : "Все этапы завершены")),

      card(title("🏆 Победители"), groups.length ? groups.map((gr) => {
        const st = stages.find((s) => s.num === gr.stage);
        return h("div", { class: "gv-wgroup" },
          h("div", { class: "gv-stage-title" }, stageName(gr.stage, st && st.is_final)),
          ...gr.rows.map((w) => {
            const me = w.user_id === S.user.id;
            return h("div", { class: "gv-win" + (me ? " me" : "") },
              h("div", { class: "gv-win-who" },
                h("span", { class: "gv-win-place" }, medal(w.place)),
                h("span", { class: "gv-win-name" }, (w.name || "ID " + w.user_id) + (me ? " (вы)" : ""))),
              pill(w.prize_text, "gold"));
          }));
      }) : empty("Победители появятся после завершения первого этапа")),

      btn("🚀 К обмену", "primary wide gv-cta", () => go("swap")),
    ];
  };

  // ---------- админ: черновик нового розыгрыша ----------
  let gd = null;
  const newStage = () => ({ places: 3, prizes: ["", "", ""] });
  const initDraft = () => ({ mode: "classic", title: "", rules: "", stages: [newStage()] });

  function setMode(mode) {
    gd.mode = mode;
    if (mode === "final") {
      if (gd.stages.length === 1) while (gd.stages.length < FINAL_DEFAULT) gd.stages.push(newStage());
      else if (gd.stages.length < 2) gd.stages.push(newStage());
    }
    render();
  }

  function stageEditor(st, i) {
    const fin = gd.mode === "final" && i === gd.stages.length - 1;
    const places = h("input", { type: "number", inputmode: "numeric", min: "1", max: "10", value: String(st.places), "data-key": `gv_n${i}` });
    places.addEventListener("change", () => {
      const n = Math.max(1, Math.min(10, parseInt(places.value, 10) || 1));
      st.places = n;
      while (st.prizes.length < n) st.prizes.push("");
      st.prizes.length = n;
      render();
    });
    const prizes = st.prizes.map((p, j) => {
      const inp = h("input", { placeholder: `Приз за ${j + 1} место`, value: p, maxlength: "60", "data-key": `gv_p${i}_${j}` });
      inp.addEventListener("input", () => { st.prizes[j] = inp.value; });
      return h("div", { class: "gv-prize-edit" }, h("span", {}, medal(j + 1)), inp);
    });
    const minStages = gd.mode === "final" ? 2 : 1;
    return card(
      h("div", { class: "between" },
        h("b", {}, stageName(i + 1, fin)),
        btn("✕", "gv-x", () => { gd.stages.splice(i, 1); render(); }, { disabled: gd.stages.length <= minStages, "aria-label": "Удалить этап" })),
      fin ? muted("Сюда выходят призёры всех отборочных этапов. Разыгрывается только между ними.") : null,
      h("label", {}, "Количество призовых мест", places),
      ...prizes);
  }

  function editorScreen() {
    const titleInp = h("input", { placeholder: "Новогодний марафон", maxlength: "100", value: gd.title, "data-key": "gv_title" });
    titleInp.addEventListener("input", () => { gd.title = titleInp.value; });
    const rulesInp = h("textarea", {
      rows: "6", maxlength: "4000", "data-key": "gv_rules",
      placeholder: "Условия розыгрыша.\nСтроки вида «1 место — NFT» оформятся как призы.\n**Жирный** выделяется двойными звёздочками.",
    });
    rulesInp.value = gd.rules;
    rulesInp.addEventListener("input", () => { gd.rules = rulesInp.value; });

    const modeBtn = (key) => h("button", { type: "button", class: "gv-mode" + (gd.mode === key ? " on" : ""), onclick: () => setMode(key) },
      h("b", {}, MODES[key].name), h("small", {}, MODES[key].sub));

    const launch = async () => {
      const stages = gd.stages.map((s) => ({ places_count: s.places, prizes: s.prizes.map((p) => p.trim() || "Приз") }));
      const data = {
        title: gd.title, rules_text: gd.rules, stages,
        kind: gd.mode === "classic" ? "classic" : "elimination", has_final: gd.mode === "final",
      };
      if (!await ask(`Запустить «${gd.title.trim() || "розыгрыш"}»?\nФормат: ${MODES[gd.mode].name}\nЭтапов: ${stages.length}`)) return;
      if (await act("admin.giveaway_save", { data }, "Розыгрыш запущен")) { gd = null; render(); }
    };

    return [
      card(title("🎄 Новый розыгрыш"),
        h("label", {}, "Название", titleInp),
        h("label", {}, "Детали для участников", rulesInp)),
      card(title("🎯 Формат"),
        h("div", { class: "gv-modes" }, modeBtn("classic"), modeBtn("elim"), modeBtn("final")),
        h("div", { class: "gv-info" }, MODES[gd.mode].info)),
      ...gd.stages.map(stageEditor),
      gd.stages.length < MAX_STAGES ? btn("➕ Добавить этап", "ghost wide", () => {
        gd.stages.splice(gd.mode === "final" ? gd.stages.length - 1 : gd.stages.length, 0, newStage());
        render();
      }) : null,
      btn("🚀 Запустить розыгрыш", "primary wide", launch),
    ];
  }

  // ---------- админ: идущий розыгрыш ----------
  function activeScreen(g) {
    const stages = (S.admin.giveaway_stages || []).map((s) => ({
      num: s.stage_num, places: s.places_count, prizes: s.prizes_list || [], status: s.status, is_final: Boolean(s.is_final),
    }));
    const pending = stages.find((s) => s.status === "pending") || null;
    const elim = g.kind === "elimination", fin = Boolean(g.has_final);
    const out = (S.admin.giveaway_qualifiers || []).length;
    const winners = S.admin.giveaway_winners || [];

    const finishText = !pending ? "" : pending.is_final
      ? "Подвести итоги гранд-финала и закрепить победителей?"
      : elim
        ? `Подвести итоги этапа ${pending.num}? Призёры выбудут из следующих этапов${fin ? ", но выйдут в гранд-финал" : ""}.`
        : `Подвести итоги этапа ${pending.num} и закрепить победителей?`;

    const groups = [];
    for (const w of winners) {
      let gr = groups.find((x) => x.stage === w.stage);
      if (!gr) { gr = { stage: w.stage, rows: [] }; groups.push(gr); }
      gr.rows.push(w);
    }

    return [
      card(
        h("div", { class: "between" }, title("🎄 " + g.title), pill(formatLabel(g.kind, fin), "gold")),
        stages.length > 1 ? timeline(stages, pending && pending.num) : null,
        muted("Оборот считается с момента старта или завершения прошлого этапа."),
        elim ? muted(fin ? `Уже вышли в гранд-финал: ${out}` : `Уже выиграли призы и выбыли: ${out}`) : null,
        ...stages.map((st) => h("div", { class: "gv-stage-row " + (st.status === "finished" ? "done" : pending === st ? "now" : "next") },
          h("div", {}, h("b", {}, stageName(st.num, st.is_final)), muted(`${st.places} мест · ${st.prizes.join(" · ")}`)),
          pill(st.status === "finished" ? "Завершён" : pending === st ? "Идёт" : "Ожидает", st.status === "finished" ? "green" : pending === st ? "amber" : ""))),
        pending
          ? btn(pending.is_final ? "🏁 Подвести итоги гранд-финала" : `🏁 Подвести итоги этапа ${pending.num}`, "primary wide", async () => {
              if (await ask(finishText)) await act("admin.giveaway_finish", {}, "Этап завершён");
            })
          : muted("Все этапы завершены"),
        btn("Остановить розыгрыш", "red", async () => {
          if (await ask("Остановить розыгрыш? Он пропадёт у пользователей.")) act("admin.giveaway_stop", {}, "Остановлен");
        })),

      card(title("🏅 Победители"), groups.length ? groups.map((gr) => {
        const st = stages.find((s) => s.num === gr.stage);
        return h("div", { class: "gv-wgroup" },
          h("div", { class: "gv-stage-title" }, stageName(gr.stage, st && st.is_final)),
          ...gr.rows.map((w) => h("div", { class: "gv-admin-win" },
            h("div", {},
              h("b", {}, `${medal(w.place)} ${w.name || "ID " + w.user_id}`),
              muted(`@${w.username || w.user_id} · оборот ${fmt(w.turnover)} $`)),
            h("div", { class: "gv-admin-win-side" },
              pill(w.prize_text, "gold"),
              Number(w.is_paid) === 1 ? pill("Выдан", "green")
                : btn("Выдать", "green", () => act("admin.giveaway_pay", { id: w.id }, "Приз выдан"))))));
      }) : muted("Пока никого нет")),
    ];
  }

  window.giveawaysScreen = function giveawaysScreen() {
    const g = S.admin && S.admin.giveaway;
    if (g) { gd = null; return activeScreen(g); }
    if (!gd) gd = initDraft();
    return editorScreen();
  };

  // Если состояние уже загрузилось раньше этого файла, перерисовать с новыми экранами.
  if (typeof S !== "undefined" && S) { signature = ""; render(); }
})();
