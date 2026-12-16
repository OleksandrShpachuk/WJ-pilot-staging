"use strict";

const find = id => document.getElementById(id);
const key = "wj-staging:99999/01:sync-v1";
const LEGACY = "99999-01";
const stateKey = project => project === LEGACY ? key : "wj-staging:" + project + ":sync-v2";
const catalogKey = key + ":catalog";
const archiveKey = key + ":archived";
const journal = find("journal");
const checks = new Map();
let project = LEGACY;
let catalog = {[LEGACY]: legacyWelds};
let welds = legacyWelds;
let template = null;
let archived = new Set();
let archiveSupported = false;
let archiveView = false;
let moving = false;
let revisionSupported = false;
try {
  Object.assign(catalog, JSON.parse(localStorage.getItem(catalogKey) || "{}"));
  archived = new Set(JSON.parse(localStorage.getItem(archiveKey) || "[]"));
} catch {
  // The legacy journal remains available if the cached catalog cannot be read.
}
const editor = find("editor");
const form = find("form");
const stampInput = find("stamp");
const stampError = find("stamp-error");
const mobileEditor = window.matchMedia("(max-width: 600px)");
const visualViewport = window.visualViewport;

function fitEditorToViewport(keepFocusVisible) {
  if (!editor.open || !mobileEditor.matches) {
    editor.style.removeProperty("--editor-bottom");
    editor.style.removeProperty("--editor-height");
    return;
  }
  if (visualViewport && Math.abs(visualViewport.scale - 1) < 0.02) {
    const bottom = Math.max(0, window.innerHeight - visualViewport.offsetTop - visualViewport.height);
    editor.style.setProperty("--editor-bottom", Math.round(bottom) + "px");
    editor.style.setProperty("--editor-height", Math.floor(visualViewport.height) + "px");
  } else {
    editor.style.removeProperty("--editor-bottom");
    editor.style.removeProperty("--editor-height");
  }
  const field = document.activeElement;
  if (keepFocusVisible && field instanceof HTMLInputElement && editor.contains(field)) {
    const bounds = editor.getBoundingClientRect();
    const target = field.getBoundingClientRect();
    if (target.bottom > bounds.bottom - 12) editor.scrollTop += target.bottom - bounds.bottom + 12;
    else if (target.top < bounds.top + 12) editor.scrollTop -= bounds.top + 12 - target.top;
  }
}

visualViewport?.addEventListener("resize", () => fitEditorToViewport(true));
visualViewport?.addEventListener("scroll", () => fitEditorToViewport(false));
window.addEventListener("resize", () => fitEditorToViewport(true));
editor.addEventListener("focusin", () => fitEditorToViewport(true));
editor.addEventListener("close", () => fitEditorToViewport(false));

function clearStampError() {
  stampInput.removeAttribute("aria-invalid");
  stampError.textContent = "";
}

function showStampError() {
  stampError.textContent = "Введите клеймо сварщика.";
  stampInput.setAttribute("aria-invalid", "true");
  stampInput.focus({preventScroll: true});
  fitEditorToViewport(true);
}

stampInput.addEventListener("input", clearStampError);
stampInput.addEventListener("invalid", event => {
  if (!stampInput.validity.valueMissing) return;
  event.preventDefault();
  showStampError();
});
let records = {};
let state = {records: {}, pending: []};
const config = Object.freeze({url: "staging://local-api"});
let syncing = false;
let repeatSync = false;
let editing = [];

function load() {
  try {
    state = project ? stored(project) : {records: {}, pending: []};
    records = {...state.records};
    for (const {weld, stamp, date} of state.pending) records[weld] = {stamp, date};
    return true;
  } catch {
    find("feedback").textContent = "Не удалось прочитать записи на телефоне.";
    return false;
  }
}

load();
// STAGING: never reads a production connection or credentials.

const rows = new Map();
let markedSaved = null;
let returnTarget = null;
let pendingReturnTimer = 0;

function stopWeldReturn() {
  returnTarget = null;
  window.clearTimeout(pendingReturnTimer);
}

function showSavedWeld(id) {
  const target = checks.get(id);
  const row = target?.closest(".weld");
  if (!row || target.disabled) return;
  if (markedSaved) {
    markedSaved.classList.remove("just-saved");
    markedSaved.querySelector(".saved-marker").hidden = true;
  }
  markedSaved = row;
  row.classList.add("just-saved");
  row.querySelector(".saved-marker").hidden = false;
  returnTarget = target;

  function restore() {
    if (returnTarget !== target || !target.isConnected || editor.open) return;
    const active = document.activeElement;
    if (active !== target && active !== document.body && active !== find("edit")) return;
    if (active !== target) target.focus({preventScroll: true});
    row.scrollIntoView({block: "center", behavior: "instant"});
  }

  restore();
  // Chrome can finish closing the dialog or dismissing the Android keyboard
  // after the submit handler. Re-anchor once after the viewport settles.
  window.requestAnimationFrame(() => { if (returnTarget === target && document.activeElement !== target) restore(); });
  pendingReturnTimer = window.setTimeout(() => {
    restore();
    if (returnTarget === target) stopWeldReturn();
  }, 420);
}

for (const event of ["pointerdown", "touchstart", "keydown", "wheel"]) {
  window.addEventListener(event, stopWeldReturn, {capture: true, passive: true});
}
function showCatalog() {
  const ids = Object.keys(catalog).filter(id => archived.has(id) === archiveView).sort();
  const next = ids.includes(project) ? project : ids[0] ?? null;
  journal.replaceChildren(...ids.map(id => new Option(id, id)));
  journal.disabled = !next;
  journal.value = next ?? "";
  find("active-view").setAttribute("aria-pressed", String(!archiveView));
  find("archive-view").setAttribute("aria-pressed", String(archiveView));
  const empty = find("empty-view");
  empty.hidden = Boolean(next);
  empty.textContent = archiveView ? "Архив пуст." : "Активных журналов пока нет.";
  if (next !== project) showJournal(next);
}

function showJournal(id) {
  if (editor.open && id !== project) editor.close();
  project = id;
  welds = catalog[id] ?? [];
  records = {};
  state = {records: {}, pending: []};
  load();
  stopWeldReturn();
  markedSaved = null;
  checks.clear();
  rows.clear();
  const list = find("welds");
  list.replaceChildren();
  for (const {id} of welds) {
    const row = document.createElement("label");
    row.className = "weld";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.setAttribute("aria-label", id);
    checkbox.addEventListener("change", update);
    const detail = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = id;
    const values = document.createElement("small");
    const savedMarker = document.createElement("small");
    savedMarker.className = "saved-marker";
    savedMarker.hidden = true;
    savedMarker.textContent = "Только что сохранён";
    detail.append(title, values, savedMarker);
    const badge = document.createElement("span");
    row.append(checkbox, detail, badge);
    list.append(row);
    checks.set(id, checkbox);
    rows.set(id, {badge, values});
  }
  update();
  window.dispatchEvent(new Event("weld-map-context"));
}

function selectView(next) {
  archiveView = next;
  showCatalog();
  update();
  synchronize();
}

find("active-view").onclick = () => selectView(false);
find("archive-view").onclick = () => selectView(true);

journal.onchange = () => {
  find("feedback").textContent = "";
  showJournal(journal.value);
  synchronize();
};

function selected() {
  return [...checks].filter(([, checkbox]) => checkbox.checked).map(([id]) => id);
}

function update() {
  const selection = selected().length;
  const done = welds.filter(({id}) => records[id]).length;
  find("count").textContent = "Заполнено " + done + " из " + welds.length;
  find("percent").textContent = welds.length ? Math.round(done * 100 / welds.length) + "%" : "—";
  find("progress").value = done;
  find("progress").max = welds.length || 1;
  const isArchived = archived.has(project);
  const move = find("archive-action");
  move.hidden = !project || !archiveSupported;
  move.textContent = isArchived ? "Вернуть в работу" : "В архив";
  move.disabled = syncing || moving || !config || !navigator.onLine || state.pending.length > 0;
  find("edit").disabled = selection === 0 || !project || isArchived;
  find("all").disabled = !project || isArchived;
  for (const checkbox of checks.values()) checkbox.disabled = isArchived;
  find("edit").textContent = selection ? "Заполнить (" + selection + ")" : "Заполнить";
  const matches = template && template.project === project && sameWelds(welds, template.welds);
  find("export").disabled = done === 0 || !matches || state.pending.length > 0;
  const register = find("register");
  const existing = template && catalog[template.project];
  register.textContent = existing ? "Обновить список швов" : "Добавить в общий список";
  register.disabled = !template || !config || !navigator.onLine || syncing || moving ||
    (existing && (matches || template.project !== project || isArchived || state.pending.length ||
      !revisionSupported || !template.previous || !sameWelds(existing, template.previous)));
  find("all").textContent = selection === welds.length ? "Снять выбор" : "Выбрать все";
  for (const [id, {badge, values}] of rows) {
    const record = records[id];
    const pending = state.pending.some(change => change.weld === id);
    badge.className = pending ? "badge pending" : record ? "badge done" : "badge";
    badge.textContent = pending ? "На устройстве · в очереди" : record ? "Сохранено в тестовом журнале" : "Пусто";
    values.textContent = record ? [record.stamp, record.date.split("-").reverse().join(".")].join(" · ") : "";
  }
}

find("all").onclick = () => {
  const checked = selected().length < welds.length;
  for (const checkbox of checks.values()) checkbox.checked = checked;
  update();
};

find("edit").onclick = () => {
  if (!project || archived.has(project) || !load()) return;
  editing = selected();
  form.reset();
  clearStampError();
  const existing = editing.length === 1 ? records[editing[0]] : null;
  if (existing) {
    for (const name of ["stamp", "date"]) form.elements[name].value = existing[name];
  }
  find("form-title").textContent = editing.length > 1 ? "Групповой ввод" : "Данные сварки";
  find("selection").textContent = editing.join(", ");
  const filled = editing.filter(id => records[id]).length;
  find("replace").textContent = filled ? "Сохранение заменит данные в " + filled + " заполненных строках." : "";
  find("form-error").textContent = "";
  editor.showModal();
  editor.scrollTop = 0;
  fitEditorToViewport(true);
};
find("cancel").onclick = () => editor.close();
form.onsubmit = event => {
  event.preventDefault();
  if (!project || archived.has(project)) {
    find("form-error").textContent = "Журнал в архиве. Верните его в работу для изменения.";
    return;
  }
  const data = new FormData(form);
  const record = {
    stamp: data.get("stamp").trim(),
    date: data.get("date")
  };
  if (!record.stamp) {
    showStampError();
    return;
  }
  if (!load()) {
    find("form-error").textContent = "Не удалось прочитать записи. Попробуйте открыть журнал заново.";
    return;
  }
  const next = {
    ...state,
    pending: [...state.pending, ...editing.map(weld => ({weld, operation: crypto.randomUUID(), ...record}))]
  };
  try {
    localStorage.setItem(stateKey(project), JSON.stringify(next));
  } catch {
    find("form-error").textContent = "Телефон не смог сохранить записи. Данные остались в форме.";
    return;
  }
  load();
  const saved = [...editing];
  for (const id of saved) checks.get(id).checked = false;
  editor.close();
  find("feedback").textContent = "Сохранено на этом устройстве: " + saved.join(", ") + ".";
  update();
  stopWeldReturn();
  showSavedWeld(saved[0]);
  synchronize();
};

find("template").onchange = async event => {
  const file = event.currentTarget.files[0];
  const status = find("template-status");
  template = null;
  update();
  status.textContent = "";
  if (!file) return;
  try {
    const parsed = await inspectWorkbook(file);
    if (!/^99\d{3}-\d{2}$/.test(parsed.project)) throw new Error("STAGING: только тестовые проекты 99000–99999. Не загружайте производственные документы.");
    if (find("template").files[0] !== file) return;
    if (catalog[parsed.project] && !sameWelds(catalog[parsed.project], parsed.welds)) {
      parsed.previous = catalog[parsed.project];
      const incoming = new Set(parsed.welds.map(w => w.id));
      const missing = parsed.previous.filter(w => !incoming.has(w.id));
      if (missing.length) throw new Error("Отсутствуют прежние швы: " + missing.map(w => w.id).join(", "));
      const old = new Set(parsed.previous.map(w => w.id));
      parsed.added = parsed.welds.filter(w => !old.has(w.id)).map(w => w.id);
    }
    template = parsed;
    if (catalog[parsed.project]) {
      archiveView = archived.has(parsed.project);
      showJournal(parsed.project);
      showCatalog();
    }
    status.textContent = parsed.project + " · " + parsed.welds.length + " швов";
    if (parsed.previous) {
      status.textContent += " · Новых швов — " + parsed.added.length + ". " + parsed.added.join(", ");
      if (!revisionSupported) status.textContent += " Синхронизируйте журнал с обновлённым Apps Script v0.5.3.";
    }
  } catch (error) {
    if (find("template").files[0] === file) status.textContent = error.message;
  }
  update();
};

find("register").onclick = async () => {
  const selectedTemplate = template;
  const status = find("template-status");
  if (!config || !selectedTemplate) return;
  const previous = selectedTemplate.previous;
  if (find("register").disabled) return;
  if (previous && !confirm(selectedTemplate.project + " · Обновить строки и добавить пустых швов — " +
      selectedTemplate.added.length + "? Клейма и даты берутся из приложения.")) return;
  moving = true;
  update();
  try {
    const result = await requestJournal(config, selectedTemplate.project, [], selectedTemplate.welds, undefined, previous);
    const id = selectedTemplate.project;
    if (previous && !result.journals?.some(item => item.project === id && sameWelds(item.welds, selectedTemplate.welds))) {
      throw new Error("Сервер не подтвердил обновление.");
    }
    localStorage.setItem(stateKey(id), JSON.stringify({...stored(id), records: result.records}));
    saveCatalog(result);
    if (!catalog[selectedTemplate.project]) throw new Error("Обновите развёртывание Apps Script.");
    showCatalog();
    if (template === selectedTemplate) {
      archiveView = false;
      showJournal(selectedTemplate.project);
      showCatalog();
      status.textContent = selectedTemplate.project + (previous ? " обновлён." : " добавлен в общий список.");
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    moving = false;
    synchronize();
  }
  update();
};

find("export").onclick = async () => {
  if (!load() || state.pending.length || template?.project !== project ||
      !sameWelds(welds, template.welds)) return;
  try {
    const url = URL.createObjectURL(workbookFor(records, template, welds));
    const link = document.createElement("a");
    link.href = url;
    link.download = project + "-WJ-filled.xlsx";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    find("feedback").textContent = "Файл Excel передан на скачивание.";
  } catch (error) {
    find("feedback").textContent = "Не удалось подготовить Excel. " + error.message;
  }
};

function connection() {
  find("connection").classList.toggle("offline", !navigator.onLine);
  find("connection").textContent = navigator.onLine ? "В сети" : "Без связи";
  update();
}

window.addEventListener("online", () => {
  connection();
  synchronize();
});
window.addEventListener("offline", connection);
window.addEventListener("storage", event => {
  if (event.key === stateKey(project) || event.key === null) {
    load();
    update();
  }
});

showCatalog();
showJournal(project);
connection();

async function prepareOffline() {
  const status = find("offline");
  if (!("serviceWorker" in navigator)) {
    status.textContent = "Офлайн-режим недоступен в этом браузере.";
    return;
  }
  try {
    await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
    status.textContent = "Офлайн готов. Очередь обрабатывается локальным тестовым API при восстановлении связи.";
  } catch {
    status.textContent = "Офлайн-режим не настроился. Обновите страницу в зоне Wi-Fi.";
  }
}

prepareOffline();

async function requestJournal(connection, id, changes, register, archived, previous) {
  if (connection !== config) throw new Error("STAGING: запрещён внешний API.");
  return await stagingRequest({project:id, changes, register, archived, previous});
}

function saveCatalog(result) {
  if (!Array.isArray(result.journals)) return;
  for (const item of result.journals) catalog[item.project] = item.welds;
  if (Array.isArray(result.archived)) {
    archiveSupported = true;
    archived = new Set(result.archived);
    localStorage.setItem(archiveKey, JSON.stringify(result.archived));
  }
  revisionSupported = Boolean(result.revisionSupported);
  localStorage.setItem(catalogKey, JSON.stringify(catalog));
  if (project && !sameWelds(welds, catalog[project])) showJournal(project);
  showCatalog();
}

function stored(id) {
  return JSON.parse(localStorage.getItem(stateKey(id)) || '{"records":{},"pending":[]}');
}

async function synchronize() {
  const status = find("sync-status");
  if (syncing || moving) {
    repeatSync = true;
    return;
  }
  if (!config || !navigator.onLine || !load()) {
    status.textContent = !config ? "Синхронизация не настроена." :
      "Синхронизация ожидает подключения. В очереди журнала: " + state.pending.length;
    return;
  }
  syncing = true;
  const active = project ?? LEGACY;
  update();
  try {
    const connection = config;
    const queued = Object.keys(catalog).filter(id => id !== active && stored(id).pending.length);
    status.textContent = "Синхронизация…";
    for (const id of [active, ...queued]) {
      const batch = stored(id).pending.slice(0, 200);
      const result = await requestJournal(connection, id, batch);
      if (config !== connection) return;
      const acknowledged = new Set(batch.map(item => item.operation));
      const remaining = stored(id).pending.filter(item => !acknowledged.has(item.operation));
      localStorage.setItem(stateKey(id), JSON.stringify({records: result.records, pending: remaining}));
      saveCatalog(result);
      repeatSync ||= remaining.length > 0;
    }
    load();
    update();
    status.textContent = "Тестовая синхронизация (на устройстве) в " + new Date().toLocaleTimeString("ru-RU", {hour: "2-digit", minute: "2-digit"});
  } catch (error) {
    status.textContent = "Синхронизация не завершена. " + error.message;
  } finally {
    syncing = false;
    update();
    if (repeatSync) {
      repeatSync = false;
      synchronize();
    }
  }
}

find("archive-action").onclick = async () => {
  const id = project;
  if (!id || !config || syncing || moving || !load() || state.pending.length) return;
  const target = !archived.has(id);
  if (!window.confirm(target ? "Перенести " + id + " в общий архив?" : "Вернуть " + id + " в работу?")) return;
  const status = find("archive-status");
  status.hidden = false;
  status.textContent = "Сохранение…";
  moving = true;
  update();
  try {
    const result = await requestJournal(config, id, [], undefined, target);
    if (!Array.isArray(result.archived) || result.archived.includes(id) !== target) {
      throw new Error("Сервер не подтвердил изменение архива.");
    }
    saveCatalog(result);
    status.textContent = target ? id + " перенесён в архив." : id + " возвращён в работу.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    moving = false;
    update();
    synchronize();
  }
};

find("sync-now").onclick = synchronize;
window.addEventListener("offline", synchronize);
window.addEventListener("focus", synchronize);
setInterval(() => {
  if (!document.hidden) synchronize();
}, 30000);
synchronize();
