const $ = (id) => document.getElementById(id);

chrome.storage.local.get({ token: "", port: 8765, allowlist: [], indicator: true, idleDetachMs: 120000, provisionedBy: "", provisionedAt: 0 }).then((cfg) => {
  const src = cfg.provisionedBy === "native-host" ? `token received from the native host ${cfg.provisionedAt ? "at " + new Date(cfg.provisionedAt).toLocaleString() : ""}` : (cfg.token ? "token entered manually" : "not provisioned yet");
  $("ident").textContent = `Extension ID: ${chrome.runtime.id} — ${src}`;
  $("token").value = cfg.token;
  $("port").value = cfg.port;
  $("allowlist").value = (cfg.allowlist || []).join("\n");
  $("indicator").checked = cfg.indicator !== false;
  $("idleDetach").value = Math.round((cfg.idleDetachMs || 0) / 1000);
});

$("save").addEventListener("click", async () => {
  const allowlist = $("allowlist").value.split("\n").map((s) => s.trim()).filter(Boolean);
  await chrome.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 8765,
    allowlist,
    indicator: $("indicator").checked,
    idleDetachMs: Math.max(0, Number($("idleDetach").value) || 0) * 1000,
    provisionedBy: "manual",
  });
  $("status").textContent = "Saved.";
  setTimeout(() => ($("status").textContent = ""), 2000);
});

// ---------- Записи звонков → Telegram (server/telegram.js keeps the rules; the bot token stays in the env) ----------
const tg = (cmd, params) => chrome.runtime.sendMessage({ rec: true, op: "tg", cmd, params });
let tgRules = [];

function tgSay(text, ok) {
  const el = $("tgMsg");
  el.textContent = text;
  el.className = ok ? "ok" : "bad";
  if (ok) setTimeout(() => { if (el.textContent === text) el.textContent = ""; }, 4000);
}

function paintRules() {
  const box = $("tgRules");
  box.textContent = "";
  if (!tgRules.length) { box.innerHTML = '<div class="hint">Правил пока нет: записи никуда не отправляются.</div>'; return; }
  for (const r of tgRules) {
    const row = document.createElement("div");
    row.className = "rule";
    const code = document.createElement("code");
    code.textContent = r.meet;
    const to = document.createElement("span");
    to.className = "to";
    const what = [r.video !== false && "видео", r.summary !== false && "сводка"].filter(Boolean).join(" + ") || "ничего";
    to.textContent = `→ ${r.chatTitle || r.chatId}${r.threadId ? ` · топик ${r.threadTitle || r.threadId}` : ""}${r.chatTitle ? ` (${r.chatId})` : ""} · ${what}`;
    const test = document.createElement("button");
    test.textContent = "Проверить";
    test.title = "Бот пришлёт в группу короткое сообщение";
    test.onclick = async () => {
      const res = await tg("tgTest", { chatId: r.chatId, threadId: r.threadId });
      tgSay(res.ok ? `Сообщение ушло в «${r.chatTitle || r.chatId}»` : res.error, res.ok);
    };
    const del = document.createElement("button");
    del.textContent = "Удалить";
    del.onclick = () => saveRules(tgRules.filter((x) => x !== r), "Правило удалено");
    row.append(code, to, test, del);
    box.append(row);
  }
}

async function saveRules(rules, okText) {
  const res = await tg("tgSaveRules", { rules });
  if (!res.ok) return tgSay(res.error, false), false;
  tgRules = res.rules;
  paintRules();
  tgSay(okText, true);
  return true;
}

async function loadTg() {
  const res = await tg("tgStatus");
  const bot = $("tgBot");
  if (!res.ok) { bot.className = "bad"; bot.textContent = `Сервер AI Browser Bridge не ответил: ${res.error}`; return; }
  tgRules = res.rules || [];
  paintRules();
  if (!res.token) {
    bot.className = "bad";
    bot.textContent = `Токен бота не найден. Добавьте строку TELEGRAM_BOT_TOKEN=<токен от @BotFather> в ${res.envFile} — перезапуск не нужен, обновите эту страницу.`;
  } else if (res.botError) {
    bot.className = "bad";
    bot.textContent = `Бот не отвечает: ${res.botError}`;
  } else {
    bot.className = "ok";
    bot.textContent = `Отправляет бот @${res.bot.username} (токен из ${res.envFile}).`;
  }
}

$("tgFind").onclick = async () => {
  $("tgFind").disabled = true;
  const res = await tg("tgChats");
  $("tgFind").disabled = false;
  if (!res.ok) return tgSay(res.error, false);
  const sel = $("tgChat");
  sel.textContent = "";
  const first = document.createElement("option");
  first.value = "";
  first.textContent = res.chats.length ? "— выберите группу —" : "— бот не видит ни одной группы —";
  sel.append(first);
  for (const c of res.chats) {
    const o = document.createElement("option");
    o.value = c.id;
    o.textContent = `${c.title} (${c.id})`;
    o.dataset.title = c.title;
    sel.append(o);
  }
  if (res.chats.length === 1) sel.value = res.chats[0].id;
  if (!res.chats.length) tgSay("Добавьте бота в группу и напишите там сообщение, потом нажмите ещё раз", false);
};

// "https://t.me/c/3738156954/1552[/msg]" → {chatId:"-1003738156954", threadId:1552} (Telegram's "Copy link" of a topic)
function tgLink(s) {
  const m = String(s || "").trim().match(/^(?:https?:\/\/)?t\.me\/c\/(\d{5,})(?:\/(\d+))?(?:\/\d+)?\/?(?:[?#].*)?$/i);
  return m ? { chatId: "-100" + m[1], threadId: m[2] ? Number(m[2]) : null } : null;
}

$("tgAdd").onclick = async () => {
  const sel = $("tgChat");
  const manual = $("tgChatId").value.trim();
  const manualLink = tgLink(manual);
  const threadIn = $("tgThread").value.trim();
  const threadLink = tgLink(threadIn);
  let chatId = manualLink ? manualLink.chatId : manual || (threadLink && !sel.value ? threadLink.chatId : sel.value);
  let threadId = threadLink ? threadLink.threadId : threadIn ? Number(threadIn) : manualLink ? manualLink.threadId : null;
  if (threadLink && chatId && threadLink.chatId !== chatId) return tgSay("Ссылка на топик из другой группы", false);
  if (threadIn && !threadLink && !(Number.isInteger(threadId) && threadId > 0)) return tgSay("Топик: вставьте ссылку на него или номер", false);
  const opt = [...sel.options].find((o) => o.value === chatId);
  const chatTitle = opt && opt.dataset.title || "";
  if (!$("tgMeet").value.trim()) return tgSay("Вставьте ссылку на встречу", false);
  if (!chatId) return tgSay("Выберите группу, впишите её id или вставьте ссылку на топик", false);
  const rules = tgRules.filter((r) => !$("tgMeet").value.toLowerCase().includes(r.meet));   // the same meeting again replaces its rule
  const rule = { meet: $("tgMeet").value, chatId, chatTitle };
  if (threadId) rule.threadId = threadId;
  if (!$("tgVideo").checked) rule.video = false;
  if (!$("tgSummary").checked) rule.summary = false;
  if (rule.video === false && rule.summary === false) return tgSay("Включите видео или сводку — иначе правилу нечего отправлять", false);
  if (await saveRules([...rules, rule], "Правило сохранено")) {
    $("tgMeet").value = "";
    $("tgChatId").value = "";
    $("tgThread").value = "";
  }
};

loadTg();
