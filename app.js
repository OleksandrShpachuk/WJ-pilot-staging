"use strict";

const find = id => document.getElementById(id);
const key = "wj-staging:99999/01:sync-v1";
const LEGACY = "99999-01";
const stateKey = project => project === LEGACY ? key : "wj-staging:" + project + ":sync-v2";
const catalogKey = key + ":catalog";
const archiveKey = key + ":archived";
const lastJournalKey = key + ":last-journal";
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
let rememberedJournal = null;
try {
  Object.assign(catalog, JSON.parse(localStorage.getItem(catalogKey) || "{}"));
  archived = new Set(JSON.parse(localStorage.getItem(archiveKey) || "[]"));
  const last = localStorage.getItem(lastJournalKey);
  if (last && Object.hasOwn(catalog, last) && Array.isArray(catalog[last])) {
    project = last;
    rememberedJournal = last;
    archiveView = archived.has(last);
  }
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
let loadError = false;
let syncError = "";
const verifiedAt = new Map();

function setNotice(id, message, tone = "") {
  const element = find(id);
  if (element.textContent !== message) element.textContent = message;
  if (element.dataset.tone !== tone) element.dataset.tone = tone;
}

function renderSyncStatus() {
  const queued = new Set(state.pending.map(change => change.weld)).size;
  const local = queued ? "На устройстве: " + queued + " шв. ожидают синхронизации." : "";
  let title = "", detail = local, tone = "";
  if (loadError) {
    title = "Ошибка чтения данных"; tone = "error";
    detail = "Записи не удалялись. Откройте журнал заново или повторите синхронизацию.";
  } else if (!project) {
    title = "Журнал не выбран";
    detail = syncError ? "Ошибка синхронизации: " + syncError : "";
    tone = syncError ? "error" : "";
  } else if (!navigator.onLine) {
    title = "Без связи · локальный режим"; tone = "warning";
    detail = local || "Записи доступны на устройстве; проверка при подключении.";
  } else if (syncError && !syncing) {
    title = "Синхронизация не завершена"; tone = "error";
    detail = [local, syncError, "Нажмите кнопку синхронизации для повтора."].filter(Boolean).join(" ");
  } else if (syncing) {
    title = "Синхронизация…"; tone = "warning";
    detail = local || "Проверка тестового журнала.";
  } else if (queued) {
    title = "Ожидает синхронизации"; tone = "warning";
  } else if (verifiedAt.has(project)) {
    title = "Тестовый журнал синхронизирован"; tone = "success";
    detail = "На этом устройстве · " + verifiedAt.get(project).toLocaleTimeString("ru-RU", {hour: "2-digit", minute: "2-digit"});
  } else {
    title = "Ожидает проверки"; tone = "warning";
    detail = "Записи доступны локально.";
  }
  setNotice("sync-status", title, tone);
  setNotice("sync-detail", detail);
  const retry = find("sync-now");
  retry.disabled = !navigator.onLine || syncing || moving;
  const label = syncError ? "Повторить синхронизацию" : "Синхронизировать";
  retry.title = label;
  retry.setAttribute("aria-label", label);
}


function load() {
  try {
    state = project ? stored(project) : {records: {}, pending: []};
    records = {...state.records};
    loadError = false;
    for (const {weld, stamp, date, clear} of state.pending) {
      if (clear) delete records[weld];
      else records[weld] = {stamp, date};
    }
    return true;
  } catch {
    loadError = true;
    setNotice("feedback", "Не удалось прочитать записи на телефоне.", "error");
    return false;
  }
}

load();
// STAGING: never reads a production connection or credentials.

const rows = new Map();
const searchInput = find("weld-search");
const filterButtons = [...document.querySelectorAll("[data-filter]")];
let weldFilter = "all";
let visibleIds = [];
// Only the explicit "select empty" action temporarily changes the filter.
let emptySelectionReturn = null;

const weldTop = find("weld-top");
let weldTopFrame = 0;
function refreshWeldTop() {
  weldTopFrame = 0;
  const listRect = find("welds").getBoundingClientRect();
  const actionRect = weldTop.closest(".actions").getBoundingClientRect();
  const shown = weldTop.dataset.visible === "true";
  // A small hysteresis prevents repeated toggles near the scroll boundary.
  const show = Boolean(project && visibleIds.length && listRect.top < (shown ? -24 : -64) &&
      listRect.bottom > 0 && actionRect.bottom > 51);
  if (show !== shown) {
    // Remove the hidden control from focus/activation immediately. Keep its box
    // available for the reversible CSS transition, including when fading out.
    weldTop.disabled = !show;
    weldTop.setAttribute("aria-hidden", String(!show));
    weldTop.dataset.visible = String(show);
  }
}
function scheduleWeldTop() {
  if (!weldTopFrame) weldTopFrame = window.requestAnimationFrame(refreshWeldTop);
}
weldTop.onclick = () => {
  stopWeldReturn();
  const heading = find("weld-title");
  heading.focus({preventScroll: true});
  heading.scrollIntoView({
    block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
  });
};
window.addEventListener("scroll", scheduleWeldTop, {passive: true});
window.addEventListener("resize", scheduleWeldTop);
visualViewport?.addEventListener("resize", scheduleWeldTop);
if (typeof ResizeObserver !== "undefined") {
  const weldTopObserver = new ResizeObserver(scheduleWeldTop);
  weldTopObserver.observe(find("welds"));
  weldTopObserver.observe(weldTop.closest(".actions"));
}

function setWeldFilter(next) {
  weldFilter = next;
  for (const button of filterButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === next));
  }
}

function matchesSearch(id) {
  return String(id).toLocaleLowerCase().includes(searchInput.value.trim().toLocaleLowerCase());
}

function applyWeldFilter() {
  visibleIds = [];
  for (const [id, {row}] of rows) {
    const filled = Boolean(records[id]); // Includes unsynchronized local records.
    const visible = matchesSearch(id) &&
      (weldFilter === "all" || (weldFilter === "filled" ? filled : !filled));
    row.hidden = !visible;
    // Never submit a hidden weld as part of a bulk edit.
    if (visible) visibleIds.push(id);
    else checks.get(id).checked = false;
  }
  const count = find("visible-count");
  const countText = "Показано " + visibleIds.length + " из " + welds.length;
  if (count.textContent !== countText) count.textContent = countText;
  const empty = find("weld-empty");
  empty.hidden = visibleIds.length !== 0;
  const emptyText = !project ? "Выберите журнал." : !welds.length ? "В журнале нет швов." :
    searchInput.value.trim() ? "Нет совпадений. Измените поиск или фильтр." :
    weldFilter === "empty" ? "Все швы заполнены." : weldFilter === "filled" ?
      "Заполненных швов пока нет." : "В журнале нет швов.";
  if (empty.textContent !== emptyText) empty.textContent = emptyText;
  searchInput.disabled = !project || !welds.length;
  find("clear-search").disabled = searchInput.disabled || !searchInput.value;
  for (const button of filterButtons) button.disabled = searchInput.disabled;
}

searchInput.addEventListener("input", update);
find("clear-search").onclick = () => {
  searchInput.value = "";
  update();
  searchInput.focus();
};
for (const button of filterButtons) button.onclick = () => {
  emptySelectionReturn = null;
  setWeldFilter(button.dataset.filter);
  update();
};
find("select-empty").onclick = () => {
  if (find("select-empty").disabled) return;
  const previous = emptySelectionReturn ?? weldFilter;
  setWeldFilter("empty");
  update();
  for (const id of visibleIds) checks.get(id).checked = true;
  emptySelectionReturn = previous;
  update();
};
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
  if (id !== project) {
    if (editor.open) editor.close();
    searchInput.value = "";
    setWeldFilter("all");
  }
  emptySelectionReturn = null;
  project = id;
  // Remember only a real open journal; visiting an empty archive does not erase it.
  if (id && id !== rememberedJournal && Object.hasOwn(catalog, id)) {
    try {
      localStorage.setItem(lastJournalKey, id);
      rememberedJournal = id;
    } catch { /* A storage preference must never block work with welds. */ }
  }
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
    rows.set(id, {row, badge, values});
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
  applyWeldFilter();
  renderSyncStatus();
  const selection = selected().length;
  if (!selection) emptySelectionReturn = null;
  const done = welds.filter(({id}) => records[id]).length;
  find("count").textContent = "Заполнено " + done + " из " + welds.length;
  find("percent").textContent = welds.length ? Math.round(done * 100 / welds.length) + "%" : "—";
  find("progress").value = done;
  find("progress").max = welds.length || 1;
  find("progress").parentElement?.style.setProperty("--filled", String(done / (welds.length || 1)));
  const isArchived = archived.has(project);
  const canReset = project && !isArchived && !loadError && !moving;
  const filledSelection = selected().filter(id => records[id]).length;
  find("reset-selected").hidden = !canReset || !filledSelection;
  find("reset-selected").textContent = "Очистить данные (" + filledSelection + ")…";
  find("reset-all").hidden = !canReset || !done;
  const undo = canReset && state.undo;
  find("undo-reset").hidden = !undo;
  find("undo-reset").textContent = undo ? "Отменить сброс (" + undo.length + ")" : "";
  find("reset-tools").hidden = find("reset-selected").hidden && !undo;
  const move = find("archive-action");
  move.hidden = !project || !archiveSupported;
  move.textContent = isArchived ? "Вернуть в работу" : "В архив";
  move.disabled = syncing || moving || !config || !navigator.onLine || state.pending.length > 0 || loadError;
  find("edit").disabled = selection === 0 || !project || isArchived || loadError;
  find("all").disabled = !project || isArchived || !visibleIds.length;
  find("select-empty").disabled = !project || isArchived ||
    !welds.some(({id}) => !records[id] && matchesSearch(id));
  for (const checkbox of checks.values()) checkbox.disabled = isArchived;
  find("edit").textContent = selection ? "Заполнить (" + selection + ")" : "Заполнить";
  const matches = template && template.project === project && sameWelds(welds, template.welds);
  find("export").disabled = (!done && !Object.keys(state.cleared ?? {}).length) || !matches || state.pending.length > 0 || loadError || moving || syncing;
  const exportHint = find("export-hint");
  exportHint.textContent = loadError ? "Выгрузка недоступна: ошибка чтения." :
    state.pending.length ? "Выгрузка после синхронизации записей." :
    project && (done || Object.keys(state.cleared ?? {}).length) && !matches ? "Для выгрузки выберите актуальный Excel в разделе «Журнал Excel»." :
    matches ? "Источник выгрузки: " + template.sourceName : "";
  exportHint.hidden = !exportHint.textContent;
  const register = find("register");
  const existing = template && catalog[template.project];
  register.textContent = existing ? "Обновить список швов" : "Добавить в общий список";
  register.disabled = !template || !config || !navigator.onLine || syncing || moving ||
    (existing && (matches || template.project !== project || isArchived || state.pending.length ||
      !revisionSupported || !template.previous || !sameWelds(existing, template.previous)));
  find("all").textContent = selection && (emptySelectionReturn !== null || selection === visibleIds.length) ?
    "Снять выбор" : visibleIds.length === welds.length ? "Выбрать все" : "Выбрать видимые";
  for (const [id, {badge, values}] of rows) {
    const record = records[id];
    const pending = state.pending.some(change => change.weld === id);
    badge.className = pending ? "badge pending" : record ? "badge done" : "badge";
    badge.textContent = pending ? "Локально · ожидает синхр." : record ? "Подтверждено тестовым API" : "Пусто";
    values.textContent = record ? [record.stamp, record.date.split("-").reverse().join(".")].join(" · ") : "";
  }
  scheduleWeldTop();
}

find("all").onclick = () => {
  if (find("all").disabled) return;
  if (emptySelectionReturn !== null) {
    const previous = emptySelectionReturn;
    emptySelectionReturn = null;
    for (const checkbox of checks.values()) checkbox.checked = false;
    setWeldFilter(previous);
  } else {
    const checked = selected().length < visibleIds.length;
    for (const id of visibleIds) checks.get(id).checked = checked;
  }
  update();
};

find("edit").onclick = () => {
  if (!project || archived.has(project) || !load()) return;
  update();
  editing = selected();
  if (!editing.length) return;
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
  if (!editor.open || !editing.length) return;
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
    ...state, undo: null,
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
  editing = [];
  // A successful save keeps the current filter, so filled rows disappear from "empty".
  emptySelectionReturn = null;
  for (const id of saved) checks.get(id).checked = false;
  editor.close();
  // A long list of IDs would expand the sticky action bar over the journal.
  const savedSummary = saved.length <= 3 ? saved.join(", ") + "." : saved.length + " шв.";
  setNotice("feedback", "Сохранено на этом устройстве: " + savedSummary, "success");
  update();
  stopWeldReturn();
  // Under the "empty" filter a saved row must disappear; move to the
  // next visible row rather than trying to focus a hidden checkbox.
  if (!rows.get(saved[0])?.row.hidden) showSavedWeld(saved[0]);
  else {
    const savedIndex = welds.findIndex(({id}) => id === saved[0]);
    const next = welds.slice(savedIndex + 1).find(({id}) => visibleIds.includes(id))?.id ?? visibleIds[0];
    const target = checks.get(next);
    if (target && !target.disabled) {
      target.focus({preventScroll: true});
      target.closest(".weld").scrollIntoView({block: "center", behavior: "instant"});
    } else filterButtons.find(button => button.dataset.filter === weldFilter)?.focus();
  }
  synchronize();
};

find("template").onchange = async event => {
  const file = event.currentTarget.files[0];
  const status = find("template-status");
  template = null;
  update();
  setNotice("template-status", "");
  if (!file) return;
  setNotice("template-status", "Проверка Excel…", "warning");
  try {
    const parsed = await inspectWorkbook(file);
    if (!/^\d{5}-\d+(?:\.\d+)*$/.test(parsed.project)) throw new Error("STAGING: неверный формат номера проекта и дроби.");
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
    setNotice("template-status", parsed.sourceName + " · " + parsed.project + " · " + parsed.welds.length + " швов", "success");
    if (parsed.previous) {
      status.textContent += " · Новых швов — " + parsed.added.length + ". " + parsed.added.join(", ");
      if (!revisionSupported) status.textContent += " Повторите синхронизацию журнала.";
    }
  } catch (error) {
    if (find("template").files[0] === file) setNotice("template-status", error.message + " Выберите корректный тестовый Excel.", "error");
  }
  update();
};

find("register").onclick = async () => {
  const selectedTemplate = template;
  if (!config || !selectedTemplate) return;
  const previous = selectedTemplate.previous;
  if (find("register").disabled) return;
  if (previous && !confirm(selectedTemplate.project + " · Обновить строки и добавить пустых швов — " +
      selectedTemplate.added.length + "? Клейма и даты берутся из приложения.")) return;
  moving = true;
  setNotice("template-status", "Сохранение журнала…", "warning");
  update();
  try {
    const result = await requestJournal(config, selectedTemplate.project, [], selectedTemplate.welds, undefined, previous);
    const id = selectedTemplate.project;
    if (previous && !result.journals?.some(item => item.project === id && sameWelds(item.welds, selectedTemplate.welds))) {
      throw new Error("Тестовый API не подтвердил обновление.");
    }
    localStorage.setItem(stateKey(id), JSON.stringify({...stored(id), records: result.records, cleared: result.cleared ?? {}}));
    saveCatalog(result);
    if (!catalog[selectedTemplate.project]) throw new Error("Тестовый API не подтвердил добавление журнала.");
    showCatalog();
    if (template === selectedTemplate) {
      archiveView = false;
      showJournal(selectedTemplate.project);
      showCatalog();
      setNotice("template-status", selectedTemplate.sourceName + " · " + selectedTemplate.project + (previous ? " обновлён." : " добавлен в общий список."), "success");
    }
  } catch (error) {
    if (template === selectedTemplate) setNotice("template-status", "Не удалось сохранить журнал. " + error.message + " Повторите после проверки связи.", "error");
  } finally {
    moving = false;
    synchronize();
  }
  update();
};

find("export").onclick = async () => {
  if (moving || syncing || !load() || state.pending.length || template?.project !== project ||
      !sameWelds(welds, template.welds)) return;
  try {
    // Another tab can register a newer revision while this tab is open.
    const latest = JSON.parse(localStorage.getItem(catalogKey) || "{}")[project];
    if (latest && !sameWelds(latest, template.welds)) {
      throw new Error("На устройстве есть более новая ревизия. Синхронизируйте журнал и выберите актуальный Excel.");
    }
    const url = URL.createObjectURL(workbookFor(records, template, latest ?? welds, state.cleared));
    const link = document.createElement("a");
    link.href = url;
    link.download = project + "-WJ-filled.xlsx";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setNotice("feedback", "Файл Excel передан на скачивание · источник: " + template.sourceName, "success");
  } catch (error) {
    setNotice("feedback", "Не удалось подготовить Excel. " + error.message + " Выберите файл заново и повторите выгрузку.", "error");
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
  if (event.key === archiveKey && event.newValue) {
    archived = new Set(JSON.parse(event.newValue));
    update();
  } else if (event.key === catalogKey && event.newValue) {
    try {
      Object.assign(catalog, JSON.parse(event.newValue));
      if (project && !sameWelds(welds, catalog[project])) showJournal(project);
      showCatalog();
      update();
    } catch {
      // Do not change the active view on an invalid cache; retry synchronization.
    }
  } else if (event.key === stateKey(project) || event.key === null) {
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
  if (syncing || moving) {
    repeatSync = true;
    return;
  }
  if (!config || !navigator.onLine || !load()) {
    update();
    return;
  }
  syncing = true;
  syncError = "";
  const active = project ?? LEGACY;
  update();
  let processing = active;
  try {
    const connection = config;
    const queued = Object.keys(catalog).filter(id => id !== active && stored(id).pending.length);
    for (const id of [active, ...queued]) {
      if (!navigator.onLine) break;
      processing = id;
      const batch = stored(id).pending.slice(0, 200);
      const result = await requestJournal(connection, id, batch);
      if (config !== connection) return;
      // Only clear the submitted queue when the test API confirms the latest
      // value for each submitted weld. A malformed response must leave it intact.
      const confirmed = result?.records;
      const expected = new Map(batch.map(change => [change.weld, change]));
      if (!confirmed || typeof confirmed !== "object" || Array.isArray(confirmed) ||
          [...expected].some(([weld, change]) =>
            change.clear ? Object.hasOwn(confirmed, weld) || result.cleared?.[weld] !== change.operation :
            confirmed[weld]?.stamp !== change.stamp || confirmed[weld]?.date !== change.date)) {
        throw new Error("Тестовый API не подтвердил все отправленные записи.");
      }
      const acknowledged = new Set(batch.map(item => item.operation));
      const current = stored(id);
      const remaining = current.pending.filter(item => !acknowledged.has(item.operation));
      localStorage.setItem(stateKey(id), JSON.stringify({...current, records: result.records, cleared: result.cleared ?? {}, pending: remaining}));
      verifiedAt.set(id, new Date());
      saveCatalog(result);
      if (project === id) { load(); update(); }
      repeatSync ||= remaining.length > 0;
    }
    load();
    update();
  } catch (error) {
    syncError = processing + ": " + (error?.message || String(error));
    load();
  } finally {
    syncing = false;
    update();
    if (repeatSync) {
      repeatSync = false;
      if (navigator.onLine && !syncError) synchronize();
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
  setNotice("archive-status", "Сохранение…", "warning");
  moving = true;
  update();
  try {
    const result = await requestJournal(config, id, [], undefined, target);
    if (!Array.isArray(result.archived) || result.archived.includes(id) !== target) {
      throw new Error("Тестовый API не подтвердил изменение архива.");
    }
    saveCatalog(result);
    setNotice("archive-status", target ? id + " перенесён в архив." : id + " возвращён в работу.", "success");
  } catch (error) {
    setNotice("archive-status", "Не удалось изменить архив. " + error.message + " Повторите после проверки связи.", "error");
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

// Keep the two compact headers aligned even when text zoom wraps a label.
if (typeof ResizeObserver !== "undefined") {
  const tools = document.querySelector(".utility-panels");
  const headers = tools.querySelectorAll(":scope > details > summary");
  const measure = new ResizeObserver(() => {
    const height = Math.max(...Array.from(headers, header => header.scrollHeight));
    tools.style.setProperty("--header-height", height + "px");
  });
  headers.forEach(header => measure.observe(header));
}


// A reset and its undo snapshot share one atomic per-journal storage write.
const resetDialog = find("reset-dialog");
let resetPlan = null;
function resetRows(all) {
  const ids = all ? welds.map(w => w.id) : selected();
  return ids.filter(id => records[id]).map(weld => ({weld, ...records[weld]}));
}
function resetAllowed() {
  return project && !moving && !archived.has(project) && load() &&
    !JSON.parse(localStorage.getItem(archiveKey) || "[]").includes(project);
}
function askReset(all) {
  if (!resetAllowed()) return;
  update();
  const items = resetRows(all);
  if (!items.length) return;
  resetPlan = {project, all, items};
  find("reset-title").textContent = all ? "Очистить весь журнал?" : "Очистить клейма и даты?";
  find("reset-summary").textContent = "Журнал " + project.replace("-", "/") +
    " · " + items.length + " шв. " + (all ? "Сброс затронет все заполненные швы, включая скрытые фильтром." : "Только выбранные заполненные швы.");
  find("reset-ids").textContent = items.map(item => item.weld).join(", ");
  find("reset-confirm").textContent = all ? "Очистить всё" : "Очистить";
  find("reset-error").textContent = "";
  resetDialog.showModal();
  resetDialog.scrollTop = 0;
}
function applyReset(changes, undo) {
  try {
    localStorage.setItem(stateKey(project), JSON.stringify({...state, undo, pending: [...state.pending, ...changes]}));
  } catch {
    const message = "Не удалось сохранить изменения. Проверьте свободное место.";
    if (resetDialog.open) find("reset-error").textContent = message;
    else setNotice("feedback", message, "error");
    return;
  }
  if (resetDialog.open) resetDialog.close();
  stopWeldReturn();
  if (markedSaved) {
    markedSaved.classList.remove("just-saved");
    markedSaved.querySelector(".saved-marker").hidden = true;
    markedSaved = null;
  }
  for (const box of checks.values()) box.checked = false;
  load();
  update();
  setNotice("feedback", (undo ? "Очищено" : "Восстановлено") + " на устройстве · " + changes.length + " шв.", "success");
  (undo ? find("undo-reset") : filterButtons.find(b => b.dataset.filter === weldFilter))?.focus({preventScroll:true});
  synchronize();
}
find("reset-selected").onclick = () => askReset(false);
find("reset-all").onclick = () => askReset(true);
find("reset-cancel").onclick = () => resetDialog.close();
find("reset-confirm").onclick = () => {
  if (!resetDialog.open || !resetPlan) return;
  const {all, items} = resetPlan;
  if (project !== resetPlan.project || !resetAllowed() ||
      JSON.stringify(resetRows(all)) !== JSON.stringify(items)) {
    find("reset-error").textContent = "Журнал изменился. Отмените действие и проверьте выбор.";
    return;
  }
  const changes = items.map(({weld}) => ({weld, clear:true, operation:crypto.randomUUID()}));
  applyReset(changes, items.map((item, i) => ({...item, token:changes[i].operation})));
};
find("undo-reset").onclick = () => {
  const snapshot = state.undo;
  if (!snapshot?.length || !resetAllowed()) return;
  const tokens = {...state.cleared};
  for (const c of state.pending) tokens[c.weld] = c.clear ? c.operation : null;
  if (JSON.stringify(snapshot) !== JSON.stringify(state.undo) ||
      snapshot.some(({weld, token}) => !checks.has(weld) || records[weld] || tokens[weld] !== token)) {
    update();
    setNotice("feedback", "Журнал изменился. Проверьте данные перед восстановлением.", "warning");
    return;
  }
  applyReset(snapshot.map(({weld,stamp,date}) => ({weld,stamp,date,operation:crypto.randomUUID()})), null);
};
