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

  function showMaps(message = "") {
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
      row.append(open);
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
              if (file && current.includes(saved) &&
                  confirm("Заменить «" + saved.name + "» на «" + file.name + "»?")) {
                changeMaps(async (connection, id) => {
                  await uploadMap(connection, id, file, {
                    mapAction: "replace", mapId: saved.id, expectedRevision: saved.revision
                  });
                  return "Новая ревизия сохранена на сервере.";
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
    status.textContent = message || (current.length
      ? current.every(item => item.file) && rendererReady ? "Карты доступны без связи." :
        "Можно открыть карты, сохранённые на устройстве."
      : "Карты не прикреплены.");
  }

  async function refreshMap() {
    const id = project;
    const connection = config;
    panel.hidden = !id;
    const key = id && connection ? JSON.stringify([connection.url, id]) : null;
    if (mutating === key && key) return;
    const sequence = ++generation;
    if (key !== selectedKey) {
      selectedKey = key;
      fileInput.value = "";
      if (viewer.open) viewer.close();
      current = [];
      rendererReady = false;
    }
    canUpload = false;
    showMaps("Загрузка карт…");
    if (!key) {
      showMaps("Подключите синхронизацию, чтобы загрузить карты.");
      return;
    }
    try {
      const cached = await cacheMap(key);
      if (sequence !== generation) return;
      current = Array.isArray(cached) ? cached : cached ? [cached] : [];
      const ready = current.length ? Boolean(await prepareRenderer().catch(() => false)) : false;
      if (sequence !== generation) return;
      rendererReady = ready;
      showMaps();
      if (!navigator.onLine) {
        if (!current.length) showMaps("На устройстве пока нет карт этого журнала.");
        return;
      }

      const result = await mapRequest(connection, id, {mapAction: "list"});
      if (!Array.isArray(result.maps)) throw new Error("Обновите Apps Script для работы с несколькими картами.");
      if (sequence !== generation) return;
      const previous = current;
      const maps = result.maps.map(map => ({
        ...map, file: previous.find(item => item.revision === map.revision)?.file
      }));
      const available = maps.map(map => map.file ? map :
        previous.find(item => item.id === map.id && item.file) ?? map);
      current = available;
      await cacheMap(key, available);
      if (sequence !== generation) return;
      showMaps();
      for (const [index, map] of maps.entries()) {
        if (sequence !== generation) return;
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
      canUpload = true;
      canReplace = result.replaceSupported === true;
      showMaps();
    } catch (error) {
      if (sequence === generation) showMaps(error.message);
    }
  }

  async function changeMaps(action) {
    const id = project;
    const connection = config;
    const key = selectedKey;
    if (!id || !connection || !key || !canUpload || mutating || !navigator.onLine || archived.has(id)) return;
    mutating = key;
    ++generation;
    showMaps("Сохранение изменений…");
    let message = "";
    try {
      message = await action(connection, id);
    } catch (error) {
      message = error.message;
    } finally {
      mutating = null;
      if (selectedKey === key) {
        await refreshMap();
        if (selectedKey === key && message) status.textContent += " " + message;
      }
    }
  }

  async function removeMap(saved) {
    if (!window.confirm("Убрать «" + saved.name + "» из этого журнала?")) return;
    await changeMaps(async (connection, id) => {
      const result = await mapRequest(connection, id, {mapAction: "remove", mapId: saved.id});
      if (!Array.isArray(result.maps) || result.maps.some(map => map.id === saved.id)) {
        throw new Error("Сервер не подтвердил удаление карты.");
      }
      return "Карта удалена из журнала.";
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
    if (!map?.id) throw new Error("Сервер не подтвердил загрузку.");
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
      if (project === id && config === connection) fileInput.value = "";
      return errors.join(" ");
    });
  };

  function renderPages(pdf) {
    const scale = zoom;
    renderQueue = renderQueue.catch(() => {}).then(async () => {
      if (currentPdf !== pdf || !viewer.open || scale !== zoom) return;
      pages.replaceChildren();
      for (let index = 1; index <= pdf.numPages; index++) {
        const page = await pdf.getPage(index);
        if (currentPdf !== pdf || !viewer.open || scale !== zoom) return;
        const original = page.getViewport({scale: 1});
        const displayScale = Math.max(100, pages.clientWidth - 8) / original.width * scale;
        const density = Math.min(window.devicePixelRatio || 1, 2);
        const rasterScale = Math.min(displayScale * density, Math.sqrt(10000000 / (original.width * original.height)));
        const viewport = page.getViewport({scale: rasterScale});
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = Math.round(original.width * displayScale) + "px";
        pages.append(canvas);
        await page.render({canvas, viewport}).promise;
      }
      if (currentPdf === pdf && scale === zoom) renderStatus.textContent = "";
    }).catch(error => {
      console.error("Weld map rendering", error);
      if (currentPdf === pdf && viewer.open) renderStatus.textContent = "Ошибка отображения: " + (error?.message || String(error)) + ". Можно скачать файл.";
    });
  }

  async function openMap(saved) {
    if (!saved || viewer.open) return;
    zoom = 1;
    pages.replaceChildren();
    renderStatus.textContent = "Открытие карты…";
    objectUrl = URL.createObjectURL(saved.file);
    const openedUrl = objectUrl;
    download.href = objectUrl;
    download.download = saved.name;
    find("map-name").textContent = saved.name;
    viewer.showModal();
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
      renderPages(pdf);
    } catch (error) {
      console.error("Weld map PDF", stage, error);
      if (viewer.open && objectUrl === openedUrl) {
        renderStatus.textContent = "Ошибка (" + stage + "): " + (error?.message || String(error)) + ". PDF можно скачать.";
      }
    }
  }

  find("map-plus").onclick = () => { if (currentPdf && zoom < 8) { zoom *= 1.4; renderPages(currentPdf); } };
  find("map-minus").onclick = () => { if (currentPdf && zoom > 1) { zoom = Math.max(1, zoom / 1.4); renderPages(currentPdf); } };
  find("map-close").onclick = () => viewer.close();
  viewer.addEventListener("close", () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    const pdf = currentPdf;
    currentPdf = null;
    renderQueue.finally(() => pdf?.destroy()).catch(() => {});
    pages.replaceChildren();
  });
  window.addEventListener("weld-map-context", refreshMap);
  window.addEventListener("online", refreshMap);
  find("sync-now").addEventListener("click", refreshMap);
  refreshMap();
})();
