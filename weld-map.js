"use strict";

(() => {
  const panel = find("map-panel");
  const fileInput = find("map-file");
  const status = find("map-status");
  const viewer = find("map-viewer");
  const pages = find("map-pages");
  const renderStatus = find("map-render-status");
  const download = find("map-download");
  const root = new URL("./vendor/pdfjs-5.6.205/", document.baseURI).href;
  const pdfModule = root + "pdf.min.mjs";
  const pdfWorker = root + "pdf.worker.min.mjs";
  let dbPromise;
  let generation = 0;
  let selectedKey = null;
  let current = [];
  let mutating = null;
  let canUpload = false;
  let rendererReady = false;
  let currentPdf;
  let zoom = 1;
  let renderQueue = Promise.resolve();
  let objectUrl;
  let openedMap = null;
  let mapPhase = "checking";
  let mapMessage = "";
  let mapTone = "warning";
  let lastCheck = null;
  const refreshButton = find("map-refresh");

  function setMapState(phase, message = "", tone = "warning") {
    mapPhase = phase;
    mapMessage = message;
    mapTone = tone;
    showMaps();
  }

  function revisionInfo(saved) {
    if (saved.expectedRevision && saved.expectedRevision !== saved.revision) {
      return {text: saved.file
        ? "Устаревшая копия. Новая ревизия: " + saved.expectedName + " — ещё не загружена."
        : "Новая ревизия ещё не загружена.", tone: "warning"};
    }
    if (!saved.file) return {text: "PDF ещё не загружен на устройство.", tone: "warning"};
    if (!navigator.onLine || mapPhase !== "verified") return {
      text: "Локальная копия · актуальность не подтверждена.", tone: "warning"};
    return {text: "Ревизия проверена · PDF на устройстве.", tone: "success"};
  }

  function updateViewerWarning() {
    if (!viewer.open || !openedMap) return;
    const latest = current.find(item => item.id === openedMap.id);
    let warning = "";
    if (latest?.expectedRevision && latest.expectedRevision !== openedMap.revision) {
      warning = "Открыта старая ревизия. Новая: " + latest.expectedName + " — ещё не загружена.";
    } else if (latest && latest.revision !== openedMap.revision) {
      warning = "Открыта старая ревизия. Закройте карту и откройте " + latest.name + ".";
    } else if (!latest && mapPhase === "verified") {
      warning = "Этой карты больше нет в актуальном списке. Открыта локальная копия.";
    } else {
      const info = revisionInfo(latest ?? openedMap);
      if (info.tone === "warning") warning = info.text;
    }
    const notice = find("map-revision-warning");
    setNotice("map-revision-warning", warning, "warning");
    notice.hidden = !warning;
  }

  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("wj-staging-maps", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("maps");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  async function cacheMap(key, value) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("maps", value === undefined ? "readonly" : "readwrite");
      const maps = tx.objectStore("maps");
      const request = value === undefined ? maps.get(key) :
        value === null ? maps.delete(key) : maps.put(value, key);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function prepareRenderer() {
    const pdfjs = await import(pdfModule);
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
    return pdfjs;
  }

  async function mapRequest(connection, id, fields) {
    if (connection !== config) throw new Error("STAGING: запрещён внешний API.");
    return await stagingRequest({project:id, ...fields});
  }

  let canReplace = false;

  function showMaps() {
    const canEdit = canUpload && navigator.onLine && !archived.has(project) && !mutating;
    find("map-upload-panel").hidden = !project || archived.has(project);
    find("map-upload").disabled = !canEdit || !fileInput.files.length;
    find("map-list").replaceChildren(...current.map(saved => {
      const row = document.createElement("li");
      const open = document.createElement("button");
      open.type = "button";
      open.className = "secondary map-name";
      open.textContent = saved.name;
      open.disabled = !saved.file;
      open.onclick = () => openMap(saved);
      const info = document.createElement("div");
      info.className = "map-file-info";
      const revision = document.createElement("small");
      revision.className = "map-revision";
      const state = revisionInfo(saved);
      revision.textContent = state.text;
      revision.dataset.tone = state.tone;
      info.append(open, revision);
      row.append(info);
      if (canEdit) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "quiet";
        remove.textContent = "Удалить";
        remove.setAttribute("aria-label", "Удалить " + saved.name);
        remove.onclick = () => removeMap(saved);
        row.append(remove);
        if (canReplace) {
          const replace = document.createElement("button");
          replace.type = "button";
          replace.className = "quiet";
          replace.textContent = "Заменить";
          replace.setAttribute("aria-label", "Заменить " + saved.name);
          replace.onclick = () => {
            const picker = document.createElement("input");
            picker.type = "file";
            picker.accept = ".pdf,application/pdf";
            picker.onchange = () => {
              const file = picker.files[0];
              if (!file) return;
              if (!current.includes(saved) || !canUpload || !navigator.onLine || mutating) {
                setNotice("map-status", "Замена не начата: список карт или связь изменились. Проверьте ревизии и выберите файл снова.", "warning");
                return;
              }
              if (confirm("Заменить «" + saved.name + "» на «" + file.name + "»?")) {
                changeMaps(async (connection, id) => {
                  const replacement = await uploadMap(connection, id, file, {
                    mapAction: "replace", mapId: saved.id, expectedRevision: saved.revision
                  });
                  // The API already confirmed a new revision. Record that fact
                  // before downloading it, even if connectivity drops right now.
                  try {
                    await markReplacement(connection, id, saved.id, replacement);
                  } catch {
                    return {message: "Замена подтверждена тестовым API, но отметку новой ревизии не удалось сохранить локально. Проверьте ревизии перед использованием.", tone: "warning"};
                  }
                  return {message: "Замена подтверждена тестовым API. Проверьте статус загрузки новой ревизии.", tone: "success"};
                });
              }
            };
            picker.click();
          };
          row.append(replace);
        }
      }
      return row;
    }));
    let message = mapMessage;
    let tone = mapTone;
    if (!message) {
      if (mapPhase === "verified") {
        message = current.length ? (rendererReady
          ? "Ревизии проверены · карты доступны без связи."
          : "Ревизии проверены, но просмотрщик недоступен. PDF можно скачать.")
          : "Карты не прикреплены.";
        tone = current.length && !rendererReady ? "warning" : "success";
        if (lastCheck) message += " " + lastCheck.toLocaleTimeString("ru-RU", {hour: "2-digit", minute: "2-digit"});
      } else if (!navigator.onLine) {
        message = current.length ? "Без связи. Доступны только локальные копии; проверьте ревизии после подключения."
          : "Без связи. На устройстве пока нет карт этого журнала.";
      } else {
        message = "Проверка ревизий…";
      }
    }
    setNotice("map-status", message, tone);
    refreshButton.hidden = !project;
    refreshButton.disabled = !navigator.onLine || !!mutating || mapPhase === "checking";
    refreshButton.textContent = mapPhase === "error" ? "Повторить проверку карт" : "Проверить ревизии";
    updateViewerWarning();
  }

  async function refreshMap() {
    const id = project;
    const connection = config;
    panel.hidden = !id;
    const key = id && connection ? JSON.stringify([connection.url, id]) : null;
    if (mutating === key && key) { showMaps(); return; }
    const sequence = ++generation;
    if (key !== selectedKey) {
      selectedKey = key;
      fileInput.value = "";
      if (viewer.open) viewer.close();
      current = [];
      rendererReady = false;
      lastCheck = null;
    }
    canUpload = false;
    setMapState(navigator.onLine ? "checking" : "offline", navigator.onLine ? "Проверка ревизий…" : "Загрузка локальных карт…");
    if (!key) {
      setMapState("offline", "Выберите журнал, чтобы загрузить карты.");
      return;
    }
    try {
      const cached = await cacheMap(key);
      if (sequence !== generation) return;
      current = Array.isArray(cached) ? cached : cached ? [cached] : [];
      const ready = current.length ? Boolean(await prepareRenderer().catch(() => false)) : false;
      if (sequence !== generation) return;
      rendererReady = ready;
      if (!navigator.onLine) { setMapState("offline"); return; }
      showMaps();

      const result = await mapRequest(connection, id, {mapAction: "list"});
      if (!Array.isArray(result.maps)) throw new Error("Тестовый API не вернул список карт.");
      if (sequence !== generation) return;
      const previous = current;
      const maps = result.maps.map(map => ({
        ...map, file: previous.find(item => item.id === map.id && item.revision === map.revision)?.file
      }));
      const available = maps.map(map => {
        if (map.file) return map;
        const old = previous.find(item => item.id === map.id && item.file);
        return old ? {...old, expectedRevision: map.revision, expectedName: map.name} : map;
      });
      current = available;
      await cacheMap(key, available);
      if (sequence !== generation) return;
      setMapState("checking", "Проверены номера ревизий. Загрузка недостающих PDF…");
      for (const [index, map] of maps.entries()) {
        if (sequence !== generation) return;
        if (!navigator.onLine) { setMapState("offline"); return; }
        if (map.file) continue;
        const {map: remote} = await mapRequest(connection, id, {mapAction: "get", mapId: map.id});
        if (sequence !== generation) return;
        if (!remote?.data || remote.revision !== map.revision) {
          throw new Error("Список карт изменился. Синхронизируйте журнал ещё раз.");
        }
        map.file = new Blob([Uint8Array.from(atob(remote.data), char => char.charCodeAt(0))], {type: "application/pdf"});
        const completed = available.slice();
        completed[index] = map;
        await cacheMap(key, completed);
        if (sequence !== generation) return;
        available[index] = map;
        current = available;
        showMaps();
      }
      const readyAfterDownload = maps.length ? Boolean(await prepareRenderer().catch(() => false)) : false;
      if (sequence !== generation) return;
      rendererReady = readyAfterDownload;
      canUpload = navigator.onLine;
      canReplace = result.replaceSupported === true;
      if (navigator.onLine) {
        lastCheck = new Date();
        setMapState("verified");
      } else setMapState("offline");
    } catch (error) {
      if (sequence === generation) {
        canUpload = false;
        setMapState("error", "Не удалось проверить или загрузить карты. " +
          (error?.message || String(error)) + " Локальные копии сохранены, если были доступны. Повторите проверку.", "error");
      }
    }
  }

  async function markReplacement(connection, id, mapId, replacement) {
    const key = JSON.stringify([connection.url, id]);
    const cached = await cacheMap(key);
    const entries = Array.isArray(cached) ? cached : cached ? [cached] : [];
    const marked = entries.map(item => item.id === mapId && item.revision !== replacement.revision
      ? {...item, expectedRevision: replacement.revision, expectedName: replacement.name} : item);
    if (selectedKey === key) { current = marked; showMaps(); }
    await cacheMap(key, marked);
  }

  async function changeMaps(action) {
    const id = project;
    const connection = config;
    const key = selectedKey;
    if (!id || !connection || !key || !canUpload || mutating || !navigator.onLine || archived.has(id)) return;
    mutating = key;
    ++generation;
    setMapState("saving", "Сохранение изменений…");
    let outcome;
    try {
      outcome = await action(connection, id);
    } catch (error) {
      outcome = {message: "Изменение не подтверждено. " + (error?.message || String(error)) + " Проверьте список карт перед повтором.", tone: "error"};
    } finally {
      mutating = null;
      if (selectedKey === key) {
        await refreshMap();
        if (selectedKey === key && outcome?.message) {
          setNotice("map-status", status.textContent + " " + outcome.message,
            mapPhase === "error" || outcome.tone === "error" ? "error" :
              mapPhase === "verified" && outcome.tone === "success" ? "success" : "warning");
          // Retain outcome across a file-picker change until next explicit refresh.
          mapMessage = status.textContent;
          mapTone = status.dataset.tone;
        }
      } else showMaps();
    }
  }

  async function removeMap(saved) {
    if (!window.confirm("Убрать «" + saved.name + "» из этого журнала?")) return;
    await changeMaps(async (connection, id) => {
      const result = await mapRequest(connection, id, {mapAction: "remove", mapId: saved.id});
      if (!Array.isArray(result.maps) || result.maps.some(map => map.id === saved.id)) {
        throw new Error("Тестовый API не подтвердил удаление карты.");
      }
      return {message: "Удаление подтверждено тестовым API.", tone: "success"};
    });
  }

  async function uploadMap(connection, id, file, action) {
    if (!/\.pdf$/i.test(file.name) || file.name.length > 150 || file.size > 5 * 1024 * 1024 ||
        await file.slice(0, 5).text() !== "%PDF-") {
      throw new Error("Нужен корректный PDF до 5 МБ.");
    }
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(",", 2)[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    const {map} = await mapRequest(connection, id, {...action, name: file.name, data});
    if (!map?.id || !map.revision || !map.name) throw new Error("Тестовый API не подтвердил загрузку.");
    return map;
  }

  fileInput.onchange = () => showMaps();
  find("map-upload").onclick = async () => {
    const files = Array.from(fileInput.files);
    if (!files.length) return;
    await changeMaps(async (connection, id) => {
      const errors = [];
      for (const file of files) {
        try {
          await uploadMap(connection, id, file, {mapAction: "add"});
        } catch (error) {
          errors.push(file.name + " — " + error.message);
        }
      }
      const count = files.length - errors.length;
      // Do not leave successful files selected for a repeat upload.
      if (project === id && config === connection && count) fileInput.value = "";
      return errors.length ? {message: "Подтверждено: " + count + " из " + files.length +
        ". " + errors.join(" ") + " Перед повторной загрузкой выберите только не добавленные файлы.", tone: "error"} :
        {message: "Добавлено PDF: " + count + ".", tone: "success"};
    });
  };

  // Keep the existing raster visible while changing its display size. A new
  // raster is rendered in the background only when a gesture has finished.
  const minZoom = 1, maxZoom = 8;
  const plus = find("map-plus"), minus = find("map-minus");
  const pointers = new Map();
  let sheets = [], renderEpoch = 0, renderTimer, activeRender;
  let tapCandidate = null, lastTap = null;

  function updateZoomButtons() {
    plus.disabled = !sheets.length || zoom >= maxZoom;
    minus.disabled = !sheets.length || zoom <= minZoom;
  }

  function layoutPages() {
    const width = Math.max(100, pages.clientWidth - 8) * zoom;
    for (const sheet of sheets) {
      sheet.width = Math.round(width);
      sheet.height = Math.round(width * sheet.original.height / sheet.original.width);
      sheet.canvas.style.width = sheet.width + "px";
      sheet.canvas.style.height = sheet.height + "px";
    }
    updateZoomButtons();
  }

  function stopRaster() {
    clearTimeout(renderTimer);
    renderEpoch++;
    activeRender?.cancel();
  }

  function scheduleRaster(delay = 120) {
    stopRaster();
    const pdf = currentPdf, epoch = renderEpoch;
    if (!pdf || !sheets.length) return;
    renderTimer = setTimeout(() => {
      renderQueue = renderQueue.catch(() => {}).then(async () => {
        const valid = () => currentPdf === pdf && viewer.open && epoch === renderEpoch;
        if (!valid()) return;
        // Render the visible pages first, keeping a bounded total raster budget
        // for longer multipage drawings. Replacements never change layout.
        const area = pages.getBoundingClientRect();
        const distance = sheet => {
          const r = sheet.canvas.getBoundingClientRect();
          return Math.max(0, area.top - r.bottom, r.top - area.bottom);
        };
        const ordered = [...sheets].sort((a,b) => distance(a) - distance(b));
        const budget = Math.min(10000000, 24000000 / ordered.length);
        for (const sheet of ordered) {
          if (!valid()) return;
          const density = Math.min(window.devicePixelRatio || 1, 2);
          const rasterScale = Math.min(sheet.width / sheet.original.width * density,
            Math.sqrt(budget / (sheet.original.width * sheet.original.height)));
          const viewport = sheet.page.getViewport({scale: rasterScale});
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.ceil(viewport.width));
          canvas.height = Math.max(1, Math.ceil(viewport.height));
          if (sheet.ready && sheet.canvas.width === canvas.width && sheet.canvas.height === canvas.height) continue;
          canvas.style.width = sheet.width + "px";
          canvas.style.height = sheet.height + "px";
          const task = sheet.page.render({canvas, viewport});
          activeRender = task;
          try {
            await task.promise;
            if (!valid()) return;
            const old = sheet.canvas;
            old.replaceWith(canvas);
            sheet.canvas = canvas;
            sheet.ready = true;
            old.width = old.height = 0;
          } finally {
            if (activeRender === task) activeRender = null;
          }
        }
        if (valid()) renderStatus.textContent = "";
      }).catch(error => {
        if (error?.name === "RenderingCancelledException" || currentPdf !== pdf || epoch !== renderEpoch || !viewer.open) return;
        console.error("Weld map rendering", error);
        setNotice("map-render-status", "Ошибка отображения: " + (error?.message || String(error)) + ". Можно скачать PDF или закрыть и открыть карту снова.", "error");
      });
    }, delay);
  }

  async function preparePages(pdf) {
    const prepared = [];
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      if (currentPdf !== pdf || !viewer.open) return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      prepared.push({page, original: page.getViewport({scale: 1}), canvas, ready: false});
    }
    if (currentPdf !== pdf || !viewer.open) return;
    sheets = prepared;
    pages.replaceChildren(...sheets.map(sheet => sheet.canvas));
    layoutPages();
    scheduleRaster(0);
  }

  function center() {
    const rect = pages.getBoundingClientRect();
    return {x: rect.left + pages.clientWidth / 2, y: rect.top + pages.clientHeight / 2};
  }

  function anchorAt(point) {
    let nearest, best = Infinity;
    for (const sheet of sheets) {
      const r = sheet.canvas.getBoundingClientRect();
      const distance = Math.max(0, r.top - point.y, point.y - r.bottom);
      if (distance < best) {
        best = distance;
        nearest = {sheet, x: (point.x - r.left) / r.width, y: (point.y - r.top) / r.height};
      }
    }
    return nearest;
  }

  function restoreAnchor(anchor, point) {
    if (!anchor) return;
    const r = anchor.sheet.canvas.getBoundingClientRect();
    pages.scrollLeft += r.left + r.width * anchor.x - point.x;
    pages.scrollTop += r.top + r.height * anchor.y - point.y;
  }

  function zoomAt(value, from, to = from) {
    if (!sheets.length || !Number.isFinite(value)) return;
    const next = Math.min(maxZoom, Math.max(minZoom, value));
    const anchor = anchorAt(from);
    if (next !== zoom) {
      stopRaster();
      zoom = next;
      layoutPages();
    }
    restoreAnchor(anchor, to);
  }

  function pair() {
    const [a,b] = pointers.values();
    return a && b ? {x: (a.x+b.x)/2, y: (a.y+b.y)/2, distance: Math.hypot(a.x-b.x,a.y-b.y)} : null;
  }

  pages.addEventListener("pointerdown", event => {
    if (event.pointerType !== "touch" || !sheets.length) return;
    const point = {x:event.clientX, y:event.clientY};
    pointers.set(event.pointerId, point);
    pages.setPointerCapture(event.pointerId);
    if (pointers.size === 1) {
      tapCandidate = {...point, time: performance.now()};
    } else {
      tapCandidate = lastTap = null;
      stopRaster();
    }
  });

  pages.addEventListener("pointermove", event => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const before = pair();
    const point = {x:event.clientX,y:event.clientY};
    pointers.set(event.pointerId, point);
    if (tapCandidate && Math.hypot(point.x-tapCandidate.x, point.y-tapCandidate.y) > 10) {
      tapCandidate = lastTap = null;
    }
    const after = pair();
    if (before && after && before.distance > 0) {
      zoomAt(zoom * after.distance / before.distance, before, after);
    } else if (pointers.size === 1 && !tapCandidate) {
      pages.scrollLeft += previous.x - point.x;
      pages.scrollTop += previous.y - point.y;
    }
  });

  function endPointer(event, cancelled = false) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (cancelled) tapCandidate = lastTap = null;
    if (!pointers.size) {
      const now = performance.now();
      if (tapCandidate && now - tapCandidate.time < 300) {
        const point = {x:event.clientX, y:event.clientY};
        if (lastTap && now - lastTap.time < 330 && Math.hypot(point.x-lastTap.x,point.y-lastTap.y) < 28) {
          zoomAt(zoom > minZoom ? minZoom : 2.5, point);
          lastTap = null;
        } else lastTap = {...point, time: now};
      }
      tapCandidate = null;
      scheduleRaster();
    }
  }
  pages.addEventListener("pointerup", endPointer);
  pages.addEventListener("pointercancel", event => endPointer(event, true));
  pages.addEventListener("lostpointercapture", event => endPointer(event, true));

  window.addEventListener("resize", () => {
    if (!viewer.open || !sheets.length) return;
    const point = center(), anchor = anchorAt(point);
    stopRaster();
    layoutPages();
    restoreAnchor(anchor, center());
    scheduleRaster();
  });

  async function openMap(saved) {
    if (!saved?.file || viewer.open) return;
    openedMap = saved;
    zoom = 1;
    sheets = [];
    updateZoomButtons();
    pages.replaceChildren();
    pages.scrollLeft = pages.scrollTop = 0;
    setNotice("map-render-status", "Открытие карты…", "warning");
    objectUrl = URL.createObjectURL(saved.file);
    const openedUrl = objectUrl;
    download.href = objectUrl;
    download.download = saved.name;
    find("map-name").textContent = saved.name;
    viewer.showModal();
    updateViewerWarning();
    let stage = "загрузка библиотеки";
    try {
      const pdfjs = await prepareRenderer();
      stage = "открытие PDF / запуск worker";
      const pdf = await pdfjs.getDocument({
        data: await saved.file.arrayBuffer(), isEvalSupported: false, useSystemFonts: true,
        cMapUrl: root + "cmaps/", cMapPacked: true,
        standardFontDataUrl: root + "standard_fonts/",
        wasmUrl: root + "wasm/", iccUrl: root + "iccs/"
      }).promise;
      if (objectUrl !== openedUrl || !viewer.open) {
        await pdf.destroy();
        return;
      }
      currentPdf = pdf;
      await preparePages(pdf);
    } catch (error) {
      console.error("Weld map PDF", stage, error);
      if (viewer.open && objectUrl === openedUrl) {
        setNotice("map-render-status", "Ошибка (" + stage + "): " + (error?.message || String(error)) + ". PDF можно скачать или открыть снова.", "error");
      }
    }
  }

  plus.onclick = () => { zoomAt(zoom * 1.4, center()); scheduleRaster(); };
  minus.onclick = () => { zoomAt(zoom / 1.4, center()); scheduleRaster(); };
  find("map-close").onclick = () => viewer.close();
  viewer.addEventListener("close", () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    openedMap = null;
    find("map-revision-warning").hidden = true;
    const pdf = currentPdf;
    currentPdf = null;
    stopRaster();
    pointers.clear();
    tapCandidate = lastTap = null;
    for (const sheet of sheets) sheet.canvas.width = sheet.canvas.height = 0;
    sheets = [];
    updateZoomButtons();
    renderQueue.finally(() => pdf?.destroy()).catch(() => {});
    pages.replaceChildren();
  });
  window.addEventListener("weld-map-context", refreshMap);
  window.addEventListener("online", refreshMap);
  window.addEventListener("offline", () => {
    canUpload = false;
    // Invalidate any in-flight metadata/download request. Cached PDFs remain usable.
    // A mutation already submitted must finish before refreshing its outcome.
    if (!mutating || mutating !== selectedKey) refreshMap();
    else showMaps();
  });
  refreshButton.onclick = refreshMap;
  find("sync-now").addEventListener("click", refreshMap);
  refreshMap();
})();
