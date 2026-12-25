/* UserGate NGFW — Секции правил.
 * page.js (MAIN world): интеграция с ExtJS-консолью UserGate.
 *
 * Идея: штатная таблица правил строится на Ext.grid.feature.Grouping
 * (Entensys.grid.feature.PositionGrouping) и группирует записи по полю
 * position_layer ("Локальные правила", "По умолчанию" и т.д.). Мы подменяем
 * ключ группировки на пару «слой + секция», а заголовок группы рисуем свой:
 * имя секции, цвет, счётчик правил, кнопка сворачивания и меню.
 * Назначения правил секциям хранятся в chrome.storage.local (через content.js)
 * и привязаны к guid правила, поэтому переживают перезагрузку страницы и
 * переименование/перемещение правил. Сами правила на устройстве не меняются.
 */
(() => {
  "use strict";
  if (window.__ugSectionsPageInstalled) return;
  window.__ugSectionsPageInstalled = true;
  // Расширение предназначено только для консоли UserGate. На остальных
  // https-страницах не регистрируем обработчики и ничего не внедряем.
  if (!looksLikeUserGatePage()) return;

  // ------------------------------------------------------------------ утилиты
  const SEP = "\u0001";
  const STYLE_ID = "ug-sections-style";
  const POLL_MS = 600;
  const PALETTE = ["#2f80ed", "#0f9d58", "#e5484d", "#f2994a", "#7b61ff", "#0ea5a4", "#d6409f", "#6b7280"];
  const DEFAULT_NAME = "Секция";

  const escHtml = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const escAttr = escHtml;
  const cssEscape = (s) => (window.CSS && typeof window.CSS.escape === "function")
    ? window.CSS.escape(String(s)) : String(s).replace(/["\\]/g, "\\$&");

  // ------------------------------------------------------------------ состояние и профили
  let state = { sections: [], assignments: {} };   // данные активного профиля (ссылки на объекты профиля)
  let store = { version: 2, profiles: [], activeByContext: {} };
  let activeProfileId = null;
  let storeLoaded = false;
  let loadStarted = false;
  let lastStoreSerialized = "";
  let currentContextKey = "";
  let currentDeviceName = "";
  let ctx = null;                 // { grid, store, view, feature }
  let gridRefreshSeq = 0;         // защита от гонок при асинхронном обновлении таблицы
  let fullRenderOrigMaxSize = null; // исходный размер кэша страниц BufferedStore
  let panelOpenWanted = false;
  let panelEl = null;
  let toastEl = null;
  let toastTimer = null;
  let getSeq = 0;
  let lastError = null;
  let pollErrCount = 0;
  const pendingLoads = new Map();

  function normalizeState(raw) {
    const out = { sections: [], assignments: {} };
    if (!raw || typeof raw !== "object") return out;
    const seen = new Set();
    if (Array.isArray(raw.sections)) {
      for (const s of raw.sections) {
        if (!s || typeof s !== "object" || s.id == null) continue;
        const id = String(s.id);
        if (seen.has(id)) continue;
        seen.add(id);
        const nm = typeof s.name === "string" && s.name.trim() ? s.name.trim() : DEFAULT_NAME;
        const color = /^#[0-9a-fA-F]{6}$/.test(String(s.color || ""))
          ? String(s.color) : PALETTE[out.sections.length % PALETTE.length];
        out.sections.push({ id, name: nm.slice(0, 120), color, collapsed: !!s.collapsed });
      }
    }
    if (raw.assignments && typeof raw.assignments === "object") {
      for (const [guid, sid] of Object.entries(raw.assignments)) {
        if (typeof guid === "string" && guid && seen.has(String(sid))) out.assignments[guid] = String(sid);
      }
    }
    return out;
  }
  function newProfileId() {
    return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  function normalizeStore(raw) {
    const out = { version: 2, profiles: [], activeByContext: {} };
    if (!raw || typeof raw !== "object") return out;
    const seen = new Set();
    const list = Array.isArray(raw.profiles) ? raw.profiles : [];
    for (const p of list) {
      if (!p || typeof p !== "object") continue;
      let id = (p.id != null && String(p.id)) || newProfileId();
      while (seen.has(id)) id = newProfileId();
      seen.add(id);
      const norm = normalizeState({ sections: p.sections, assignments: p.assignments });
      const nm = (typeof p.name === "string" && p.name.trim()) ? p.name.trim().slice(0, 80) : "Профиль";
      const created = Number(p.createdAt) || Date.now();
      out.profiles.push({
        id: id,
        name: nm,
        origin: typeof p.origin === "string" ? p.origin : "",
        deviceName: typeof p.deviceName === "string" ? p.deviceName.slice(0, 80) : "",
        createdAt: created,
        updatedAt: Number(p.updatedAt) || created,
        sections: norm.sections,
        assignments: norm.assignments
      });
    }
    if (raw.activeByContext && typeof raw.activeByContext === "object") {
      for (const [k, v] of Object.entries(raw.activeByContext)) {
        if (typeof k === "string" && k && seen.has(String(v))) out.activeByContext[k] = String(v);
      }
    }
    return out;
  }
  function getProfile(id) {
    for (const p of store.profiles) if (p.id === id) return p;
    return null;
  }
  function activeProfile() {
    return getProfile(activeProfileId);
  }
  function detectDeviceName() {
    try {
      const t = (document.title || "").trim();
      const m = t.match(/^(.*?)\s+[—–-]\s+UserGate/i);
      if (m && m[1].trim()) return m[1].trim();
    } catch (e) { /* ignore */ }
    return "";
  }
  function effectiveDeviceName() {
    return detectDeviceName() || location.hostname || location.host || "UserGate";
  }
  function contextKeyFor(dn) {
    return location.origin + "|" + (dn || effectiveDeviceName());
  }
  function uniqueProfileName(base) {
    const b = (String(base || "").trim() || "Профиль").slice(0, 70);
    const names = new Set(store.profiles.map((p) => p.name));
    if (!names.has(b)) return b;
    for (let i = 2; i < 1000; i++) {
      const n = b + " (" + i + ")";
      if (!names.has(n)) return n;
    }
    return b + " (" + Date.now().toString(36) + ")";
  }
  function createProfileObject(opts, normState) {
    const d = Date.now();
    const ns = normState || { sections: [], assignments: {} };
    return {
      id: newProfileId(),
      name: uniqueProfileName(opts && opts.name),
      origin: (opts && opts.origin) || location.origin,
      deviceName: (opts && opts.deviceName) || "",
      createdAt: d,
      updatedAt: d,
      sections: ns.sections || [],
      assignments: ns.assignments || {}
    };
  }
  function bindActiveProfile(pid) {
    const prof = getProfile(pid);
    if (!prof) {
      activeProfileId = null;
      state = { sections: [], assignments: {} };
      return false;
    }
    activeProfileId = pid;
    state = { sections: prof.sections, assignments: prof.assignments };
    return true;
  }
  function ensureContextKey() {
    if (!currentDeviceName) currentDeviceName = effectiveDeviceName();
    if (!currentContextKey) currentContextKey = contextKeyFor(currentDeviceName);
  }

  // ------------------------------------------------------------------ мост storage
  function postToContent(msg) {
    window.postMessage(Object.assign({ __ugSections: true, dir: "toContent" }, msg), "*");
  }
  function storageLoad() {
    return new Promise((resolve) => {
      const id = ++getSeq;
      let done = false;
      const finish = (v) => { if (done) return; done = true; pendingLoads.delete(id); resolve(v); };
      pendingLoads.set(id, finish);
      postToContent({ type: "load", id });
      setTimeout(() => finish({ store: null, legacy: null }), 8000);
    });
  }
  function storageSave(storeObj) {
    postToContent({ type: "save", id: ++getSeq, store: storeObj });
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.__ugSections !== true || m.dir !== "toPage") return;
    if (m.type === "loadResult") {
      const r = pendingLoads.get(m.id);
      if (r) r({ store: m.store || null, legacy: m.legacy || null });
    } else if (m.type === "bridgeReady") {
      if (!loadStarted) loadInitialStore();
    } else if (m.type === "changedStore") {
      applyIncomingStore(m.store || null);
    } else if (m.type === "togglePanel") {
      togglePanel();
    }
  });

  async function loadInitialStore() {
    if (loadStarted) return;
    loadStarted = true;
    let res = null;
    try { res = await storageLoad(); } catch (e) { res = null; }
    let rawStore = res && res.store;
    let needSave = false;
    if (!rawStore || !Array.isArray(rawStore.profiles)) {
      const legacy = res && res.legacy;
      if (legacy && typeof legacy === "object" && (Array.isArray(legacy.sections) || legacy.assignments)) {
        const detected = detectDeviceName();
        const fallback = effectiveDeviceName();
        const norm = normalizeState(legacy);
        const prof = createProfileObject({
          name: detected || fallback,
          origin: location.origin,
          deviceName: detected || ""
        }, norm);
        rawStore = { version: 2, profiles: [prof], activeByContext: {} };
        needSave = true;
      }
    }
    store = normalizeStore(rawStore);
    storeLoaded = true;
    lastStoreSerialized = JSON.stringify(store);
    maybeInitContextProfile(false);
    refreshGrid();
    if (needSave) saveStoreOnly();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
  }

  // Привязывает профиль к текущему экрану (origin + имя устройства из заголовка).
  // Если для экрана ещё нет профиля — создаёт новый с именем устройства.
  function maybeInitContextProfile(allowFallback) {
    if (!storeLoaded) return false;
    const detected = detectDeviceName();
    if (!detected && !allowFallback && !ctx) return false;
    const dn = detected || currentDeviceName || effectiveDeviceName();
    const ck = contextKeyFor(dn);
    if (ck === currentContextKey && activeProfileId && getProfile(activeProfileId)) return true;
    currentContextKey = ck;
    currentDeviceName = dn;
    let pid = store.activeByContext[ck];
    let needsSave = false;
    if (!pid || !getProfile(pid)) {
      const bound = store.profiles
        .filter((p) => p.origin === location.origin && p.deviceName === dn)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (bound) {
        pid = bound.id;
      } else {
        // Профиль, созданный до определения имени устройства (например, миграция v1):
        // привязываем его к текущему экрану вместо создания второго профиля.
        const unbound = store.profiles
          .filter((p) => p.origin === location.origin && !p.deviceName)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        if (unbound) {
          unbound.deviceName = dn;
          if (!unbound.name || unbound.name === location.hostname || unbound.name === location.host) unbound.name = dn;
          pid = unbound.id;
        } else {
          const prof = createProfileObject({ name: dn, origin: location.origin, deviceName: dn });
          store.profiles.push(prof);
          pid = prof.id;
        }
      }
      store.activeByContext[ck] = pid;
      needsSave = true;
    }
    const changed = pid !== activeProfileId;
    bindActiveProfile(pid);
    if (needsSave) saveStoreOnly();
    if (changed) {
      refreshGrid();
      if (panelOpenWanted) renderPanel();
    } else if (needsSave && panelOpenWanted) {
      renderPanel();
    }
    return true;
  }

  function applyIncomingStore(rawStore) {
    const next = normalizeStore(rawStore);
    const ser = JSON.stringify(next);
    if (ser === lastStoreSerialized) return;
    store = next;
    lastStoreSerialized = ser;
    ensureContextKey();
    let pid = store.activeByContext[currentContextKey];
    if (!pid || !getProfile(pid)) {
      if (activeProfileId && getProfile(activeProfileId)) pid = activeProfileId;
      else pid = store.profiles[0] ? store.profiles[0].id : null;
    }
    if (pid) bindActiveProfile(pid);
    else { activeProfileId = null; state = { sections: [], assignments: {} }; }
    refreshGrid();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
    if (analysisOpen && analysis) {
      try { renderAnalysis(); } catch (e) { /* ignore */ }
    }
  }

  function saveStoreOnly() {
    lastStoreSerialized = JSON.stringify(store);
    storageSave(JSON.parse(lastStoreSerialized));
    if (analysisOpen && analysis) {
      try { renderAnalysis(); } catch (e) { /* ignore */ }
    }
  }
  function saveState() {
    const prof = getProfile(activeProfileId);
    if (prof) {
      prof.sections = state.sections;
      prof.assignments = state.assignments;
      prof.updatedAt = Date.now();
    }
    saveStoreOnly();
  }

  // ------------------------------------------------------------------ операции с профилями
  async function createProfileInteractive() {
    const base = "Профиль " + (store.profiles.length + 1);
    const name = await showPrompt({
      title: "Новый профиль",
      label: "Название профиля (например, имя межсетевого экрана):",
      value: base,
      okText: "Создать"
    });
    if (!name) return;
    if (store.profiles.some((p) => p.name === name)) { toast("Профиль с таким названием уже есть"); return; }
    ensureContextKey();
    const dn = currentDeviceName || effectiveDeviceName();
    const prof = createProfileObject({ name: name, origin: location.origin, deviceName: dn });
    store.profiles.push(prof);
    store.activeByContext[currentContextKey] = prof.id;
    bindActiveProfile(prof.id);
    saveStoreOnly();
    refreshGrid();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
    toast("Создан профиль «" + prof.name + "»");
  }
  async function renameProfileInteractive() {
    const prof = activeProfile();
    if (!prof) return;
    const name = await showPrompt({
      title: "Переименовать профиль",
      label: "Новое название профиля:",
      value: prof.name,
      okText: "Сохранить"
    });
    if (!name || name === prof.name) return;
    if (store.profiles.some((p) => p.id !== prof.id && p.name === name)) { toast("Профиль с таким названием уже есть"); return; }
    prof.name = name;
    prof.updatedAt = Date.now();
    saveStoreOnly();
    if (panelOpenWanted) renderPanel();
    toast("Профиль переименован: «" + name + "»");
  }
  async function deleteProfileInteractive() {
    const prof = activeProfile();
    if (!prof) return;
    if (store.profiles.length <= 1) { toast("Нельзя удалить единственный профиль"); return; }
    const ok = await showConfirm({
      title: "Удалить профиль?",
      text: "Удалить профиль «" + prof.name + "»? Все его секции и назначения будут удалены (правила в UserGate не изменятся).",
      okText: "Удалить"
    });
    if (!ok) return;
    const id = prof.id;
    store.profiles = store.profiles.filter((p) => p.id !== id);
    for (const k of Object.keys(store.activeByContext)) {
      if (store.activeByContext[k] === id) delete store.activeByContext[k];
    }
    const wasActive = activeProfileId === id;
    if (wasActive) {
      activeProfileId = null;
      state = { sections: [], assignments: {} };
      ensureContextKey();
      const dn = currentDeviceName || effectiveDeviceName();
      let nextP = store.profiles
        .filter((p) => p.origin === location.origin && p.deviceName === dn)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
      if (!nextP) {
        nextP = createProfileObject({ name: dn, origin: location.origin, deviceName: dn });
        store.profiles.push(nextP);
      }
      store.activeByContext[currentContextKey] = nextP.id;
      bindActiveProfile(nextP.id);
    }
    saveStoreOnly();
    refreshGrid();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
    toast("Профиль «" + prof.name + "» удалён");
  }
  function switchProfile(pid) {
    const prof = getProfile(pid);
    if (!prof) return false;
    if (pid === activeProfileId) return true;
    ensureContextKey();
    bindActiveProfile(pid);
    store.activeByContext[currentContextKey] = pid;
    prof.updatedAt = Date.now();
    saveStoreOnly();
    refreshGrid();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
    toast("Профиль: «" + prof.name + "»");
    return true;
  }
  function hostFromOrigin(origin) {
    try { return new URL(origin).host; } catch (e) { return origin || ""; }
  }

  // ------------------------------------------------------------------ секции
  function getSection(id) {
    for (const s of state.sections) if (s.id === id) return s;
    return null;
  }
  function countAssigned(sectionId) {
    let n = 0;
    for (const v of Object.values(state.assignments)) if (v === sectionId) n++;
    return n;
  }
  function newSectionId() {
    return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  function nextSectionName() {
    const names = new Set(state.sections.map((s) => s.name));
    let n = 1;
    while (names.has("Секция " + n)) n++;
    return "Секция " + n;
  }

  function createSection(options, assignGuids) {
    const opts = options || {};
    const name = (typeof opts.name === "string" && opts.name.trim()) ? opts.name.trim() : nextSectionName();
    const color = opts.color || PALETTE[state.sections.length % PALETTE.length];
    const sec = { id: newSectionId(), name: name.slice(0, 120), color, collapsed: false };
    state.sections.push(sec);
    if (Array.isArray(assignGuids)) {
      for (const g of assignGuids) if (g) state.assignments[String(g)] = sec.id;
    }
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData();
    return sec;
  }
  function updateSection(id, patch) {
    const sec = getSection(id);
    if (!sec) return;
    if (patch && typeof patch.name === "string") {
      const nm = patch.name.trim();
      sec.name = (nm || DEFAULT_NAME).slice(0, 120);
    }
    if (patch && typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color)) sec.color = patch.color;
    if (patch && typeof patch.collapsed === "boolean") sec.collapsed = patch.collapsed;
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData();
  }
  function deleteSection(id) {
    const idx = state.sections.findIndex((s) => s.id === id);
    if (idx < 0) return;
    state.sections.splice(idx, 1);
    for (const g of Object.keys(state.assignments)) if (state.assignments[g] === id) delete state.assignments[g];
    saveState();
    refreshGrid();
    if (panelOpenWanted) renderPanel();
  }
  function assignGuids(guids, sectionId) {
    if (!Array.isArray(guids) || !guids.length || !getSection(sectionId)) return;
    for (const g of guids) if (g) state.assignments[String(g)] = sectionId;
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData(); else updateSelectionUi();
  }
  function unassignGuids(guids) {
    let changed = false;
    for (const g of guids || []) {
      if (g && state.assignments[String(g)]) { delete state.assignments[String(g)]; changed = true; }
    }
    if (!changed) return;
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData(); else updateSelectionUi();
  }
  function toggleSectionCollapse(id) {
    const sec = getSection(id);
    if (!sec) return;
    sec.collapsed = !sec.collapsed;
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData();
  }
  function collapseAll(collapsed) {
    let changed = false;
    for (const s of state.sections) {
      if (s.collapsed !== collapsed) { s.collapsed = collapsed; changed = true; }
    }
    if (!changed) return;
    saveState();
    refreshGrid();
    if (panelOpenWanted) updatePanelData();
  }
  function resetAll() {
    state.sections.splice(0, state.sections.length);
    for (const k of Object.keys(state.assignments)) delete state.assignments[k];
    saveState();
    refreshGrid();
    if (panelOpenWanted) renderPanel();
  }

  // ------------------------------------------------------------------ выбор в гриде
  function getSelectedRecords() {
    if (!ctx || !ctx.grid || ctx.grid.isDestroyed) return [];
    try {
      const sm = ctx.grid.getSelectionModel();
      return (sm && sm.getSelection()) || [];
    } catch (e) { return []; }
  }
  function isAssignableRecord(r) {
    try {
      return !!(r && (r.get("position_layer") || "") === "local" &&
        r.get("id") !== -1 && r.get("guid"));
    } catch (e) { return false; }
  }
  function getSelectedAssignableRecords() {
    return getSelectedRecords().filter(isAssignableRecord);
  }
  function getSelectedAssignableGuids() {
    return getSelectedAssignableRecords().map((r) => String(r.get("guid")));
  }
  function createSectionFromSelection() {
    const guids = getSelectedAssignableGuids();
    if (!guids.length) {
      toast("Выделите локальные правила в таблице (клик, Ctrl+клик, Shift+клик)");
      return null;
    }
    const sec = createSection({ name: nextSectionName() }, guids);
    openPanel(sec.id, true);
    toast("Создана секция «" + sec.name + "»: правил — " + guids.length);
    return sec;
  }

  // ------------------------------------------------------------------ заголовки групп
  function keyFor(record) {
    const layer = record.get("position_layer") || "";
    const guid = record.get("guid");
    const sid = guid ? (state.assignments[String(guid)] || "") : "";
    const sec = sid ? getSection(sid) : null;
    return layer + SEP + (sec ? sec.id : "");
  }
  function layerLabelFor(layer) {
    try {
      if (typeof window.tr === "function") {
        const key = layer === "local" ? "POSITION_LAYER_TYPE_LOCAL"
          : layer === "pre" ? "POSITION_LAYER_TYPE_PRE"
          : layer === "post" ? "POSITION_LAYER_TYPE_POST"
          : "TEMPLATE_DEFAULT";
        const v = window.tr(key);
        if (v && typeof v === "string") return v;
      }
    } catch (e) { /* ignore */ }
    if (layer === "local") return "Локальные правила";
    if (layer === "pre") return "Предварительные правила";
    if (layer === "post") return "Последующие правила";
    return "По умолчанию";
  }
  // Карта «id секции -> индекс первого правила секции в текущем порядке».
  // Строится по загруженным страницам BufferedStore и используется, чтобы
  // повторные (несмежные) блоки одной секции не рисовали копию её заголовка.
  function buildSectionFirstIndexMap() {
    if (ctx && ctx.__ugFirstSectionIndex) return ctx.__ugFirstSectionIndex;
    const map = new Map();
    const outsideMap = new Map();
    try {
      const data = ctx && ctx.store && ctx.store.getData && ctx.store.getData();
      if (data && typeof data.forEach === "function") {
        data.forEach(function (rec, idx) {
          try {
            const layer = rec ? (rec.get("position_layer") || "") : "";
            const guid = rec && rec.get("guid");
            const sid = guid ? (state.assignments[String(guid)] || "") : "";
            if (sid) {
              if (!map.has(sid)) map.set(sid, idx);
            } else if (!outsideMap.has(layer)) {
              outsideMap.set(layer, idx);
            }
          } catch (e) { /* ignore */ }
        });
      }
    } catch (e) { /* ignore */ }
    if (ctx) {
      ctx.__ugFirstSectionIndex = map;
      ctx.__ugFirstOutsideIndex = outsideMap;
    }
    return map;
  }
  function invalidateSectionFirstIndexMap() {
    if (ctx) {
      ctx.__ugFirstSectionIndex = null;
      ctx.__ugFirstOutsideIndex = null;
    }
  }
  function renderHeaderHtml(gi) {
    const sec = gi.ugSectionId ? getSection(gi.ugSectionId) : null;
    let html = "";
    if (!sec) {
      // Группа без секции (или слой до/после секций)
      const first = !!gi.ugFirstOfLayer;
      const label = first ? layerLabelFor(gi.ugLayer) : "Вне секций";
      html += '<div class="ug-layer-label' + (first ? "" : " ug-layer-label-sub") + '">' + escHtml(label) + "</div>";
      return html;
    }
    if (gi.ugFirstOfLayer) {
      html += '<div class="ug-layer-label">' + escHtml(layerLabelFor(gi.ugLayer)) + "</div>";
    }
    const collapsed = !!sec.collapsed;
    const count = countAssigned(sec.id);
    html += '<div class="ug-section-hd' + (collapsed ? " ug-collapsed" : "") + '"'
      + ' data-ug-section="' + escAttr(sec.id) + '"'
      + ' style="--ug-color:' + escAttr(sec.color) + '"'
      + ' title="Секция правил: ' + escAttr(sec.name) + '">'
      + '<span class="ug-section-toggle" data-ug-action="toggle" title="'
      + (collapsed ? "Развернуть секцию" : "Свернуть секцию") + '">' + (collapsed ? "▸" : "▾") + "</span>"
      + '<span class="ug-section-dot"></span>'
      + '<span class="ug-section-title" title="' + escAttr(sec.name) + '">' + escHtml(sec.name) + "</span>"
      + '<span class="ug-section-count" title="Правил в секции">' + count + "</span>"
      + (collapsed ? '<span class="ug-section-sub">свёрнута</span>' : "")
      + '<span class="ug-section-btn" data-ug-action="menu" title="Настроить секцию">⋯</span>'
      + "</div>";
    return html;
  }

  // ------------------------------------------------------------------ интеграция с ExtJS
  function findRulesGrid() {
    if (!window.Ext || !window.Ext.ComponentQuery || typeof window.Ext.ComponentQuery.query !== "function") return null;
    if (!document.getElementById("utm-page-firewallrules")) return null;
    let grids;
    try { grids = window.Ext.ComponentQuery.query("grid"); } catch (e) { return null; }
    for (const g of grids) {
      try {
        if (!g || g.isDestroyed) continue;
        if (typeof g.isVisible === "function" && !g.isVisible(true)) continue;
        const view = g.getView && g.getView();
        if (!view) continue;
        const el = view.getEl && view.getEl();
        if (!el || !el.dom) continue;
        if (!el.dom.closest("#utm-page-firewallrules")) continue;
        const st = g.getStore && g.getStore();
        if (!st || !st.isBufferedStore) continue;
        return g;
      } catch (e) { /* next */ }
    }
    return null;
  }
  function findPositionGrouping(grid, view) {
    let feat = null;
    try { feat = view.getFeature && view.getFeature("fgroup"); } catch (e) { /* ignore */ }
    if (!feat) {
      try {
        const list = (grid.features || []).concat(view.features || []);
        feat = list.find((f) => f && (f.id === "fgroup" || /PositionGrouping/.test(f.$className || "")));
      } catch (e) { /* ignore */ }
    }
    return feat || null;
  }

  function patchGrouper(store) {
    let gr = null;
    try { gr = store.getGrouper && store.getGrouper(); } catch (e) { gr = null; }
    if (!gr) {
      // Штатная группировка выключена — включаем по position_layer, как в обычном режиме
      try {
        store.groupField = "position_layer";
        gr = store.getGrouper && store.getGrouper();
      } catch (e) { gr = null; }
    }
    if (!gr) return false;
    if (gr.__ugPatched) return true;
    let orig = null;
    try { orig = typeof gr.getGroupString === "function" ? gr.getGroupString.bind(gr) : null; } catch (e) { orig = null; }
    gr.getGroupString = function (rec) {
      try { return keyFor(rec); } catch (e) { return orig ? orig(rec) : ""; }
    };
    gr.__ugPatched = true;
    return true;
  }

  function sectionClassSuffix(id) {
    let h = 0;
    const str = String(id == null ? "" : id);
    for (let i = 0; i < str.length; i++) h = ((h * 31) + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function updateSectionRowStyles() {
    try {
      let st = document.getElementById("ug-section-row-styles");
      if (!st && document.head) {
        st = document.createElement("style");
        st.id = "ug-section-row-styles";
        document.head.appendChild(st);
      }
      if (!st) return;
      st.textContent = state.sections.map((sec) => {
        return ".x-grid-row.ug-sec-" + sectionClassSuffix(sec.id) + " > td:first-child { box-shadow: inset 4px 0 0 " + sec.color + "; }";
      }).join("\n");
    } catch (e) { /* ignore */ }
  }

  function patchFeature(feature) {
    if (!feature.__ugPatched) {
      feature.__ugOrigSetupRowData = feature.setupRowData;
      feature.setupRowData = function (record, rowIndex, values) {
        const ret = feature.__ugOrigSetupRowData.apply(this, arguments);
        try {
          if (!feature.__ugSeenSectionBlocks) feature.__ugSeenSectionBlocks = new Set();
          if (!feature.__ugSeenOutsideLayers) feature.__ugSeenOutsideLayers = new Set();
          // В шаблоне Ext rowIndex — позиция в отрисованном диапазоне, а
          // recordIndex — абсолютный индекс записи в store. Для карты первых
          // блоков и поиска предыдущей записи нужен абсолютный индекс.
          const storeIndex = (values && typeof values.recordIndex === "number" && values.recordIndex >= 0)
            ? values.recordIndex : rowIndex;
          if (typeof storeIndex === "number") {
            if (feature.__ugLastSetupRowIndex == null || storeIndex !== feature.__ugLastSetupRowIndex + 1) {
              feature.__ugSeenSectionBlocks.clear();
              feature.__ugSeenOutsideLayers.clear();
            }
            feature.__ugLastSetupRowIndex = storeIndex;
          }
          if (values && values.groupRenderInfo && ctx) {
            const gi = values.groupRenderInfo;
            const layer = record.get("position_layer") || "";
            const guid = record.get("guid");
            const sid = guid ? (state.assignments[String(guid)] || "") : "";
            const sec = sid ? getSection(sid) : null;
            if (values.isFirstRow) {
              let repeat = false;
              if (sec) {
                const firstMap = buildSectionFirstIndexMap();
                const firstIdx = firstMap.has(sec.id) ? firstMap.get(sec.id) : null;
                if (firstIdx != null) repeat = storeIndex > firstIdx;
                else repeat = feature.__ugSeenSectionBlocks.has(sec.id);
                feature.__ugSeenSectionBlocks.add(sec.id);
              } else {
                buildSectionFirstIndexMap();
                const outMap = (ctx && ctx.__ugFirstOutsideIndex) || new Map();
                const firstIdx = outMap.has(layer) ? outMap.get(layer) : null;
                if (firstIdx != null) repeat = storeIndex > firstIdx;
                else repeat = feature.__ugSeenOutsideLayers.has(layer);
                feature.__ugSeenOutsideLayers.add(layer);
              }
              gi.ugLayer = layer;
              gi.ugSectionId = sec ? sec.id : "";
              let prev = null;
              try { prev = storeIndex > 0 ? ctx.store.getAt(storeIndex - 1) : null; } catch (e) { prev = null; }
              gi.ugFirstOfLayer = prev ? ((prev.get("position_layer") || "") !== layer) : storeIndex === 0;
              gi.ugCount = sec ? countAssigned(sec.id) : 0;
              gi.ugSectionRepeat = repeat;
              if (repeat) {
                // Повторный блок секции или повторная группа «Вне секций»
                // идёт без копии заголовка: у правил секции остаётся цветная
                // полоса слева, остальные строки просто продолжаются.
                values.isFirstRow = false;
                values.needsWrap = false;
              }
            }
          }
        } catch (e) { /* ignore */ }
        return ret;
      };
      feature.__ugPatched = true;
    }
    try {
      feature.groupHeaderTpl = new window.Ext.XTemplate('{[this.ugRender(values)]}', {
        ugRender: function (v) { return renderHeaderHtml(v); }
      });
    } catch (e) { console.warn("[UG Sections] groupHeaderTpl", e); }
  }

  function patchRowClass(view) {
    if (view.__ugPatchedRowClass) return;
    const orig = (typeof view.getRowClass === "function") ? view.getRowClass.bind(view) : null;
    view.__ugOrigRowClass = orig;
    view.getRowClass = function (record, rowIndex, rp, store) {
      let cls = "";
      if (orig) { try { cls = orig(record, rowIndex, rp, store) || ""; } catch (e) { cls = ""; } }
      try {
        const guid = record.get("guid");
        const sid = guid ? (state.assignments[String(guid)] || "") : "";
        const sec = sid ? getSection(sid) : null;
        if (sec) {
          cls += " ug-row-sec ug-sec-" + sectionClassSuffix(sec.id);
          if (sec.collapsed) cls += " ug-row-in-collapsed";
        }
      } catch (e) { /* ignore */ }
      try {
        if (analysis && analysis.flagMap) {
          const fl = analysis.flagMap[recordKeyFromRecord(record)];
          if (fl && fl.length) {
            let top = "info";
            for (const f of fl) {
              if (f.severity === "high") { top = "high"; break; }
              if (f.severity === "warn" && top !== "high") top = "warn";
            }
            cls += " ug-flag-" + top;
          }
        }
      } catch (e) { /* ignore */ }
      return cls;
    };
    view.__ugPatchedRowClass = true;
  }

  function patchViewEvents(view) {
    if (view.__ugEventsPatched) return;
    const el = view.getEl().dom;
    el.addEventListener("click", (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const hd = t.closest(".ug-section-hd");
      if (!hd) return;
      const secId = hd.getAttribute("data-ug-section");
      const actEl = t.closest("[data-ug-action]");
      const action = actEl ? actEl.getAttribute("data-ug-action") : "";
      if (action === "toggle") {
        e.preventDefault(); e.stopPropagation();
        toggleSectionCollapse(secId);
      } else if (action === "menu") {
        e.preventDefault(); e.stopPropagation();
        openPanel(secId, false);
      } else {
        e.stopPropagation(); // не отдаём клик штатному обработчику группировки
      }
    }, true);
    el.addEventListener("dblclick", (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const hd = t.closest(".ug-section-hd");
      if (!hd) return;
      if (t.closest("[data-ug-action]")) return;
      e.preventDefault(); e.stopPropagation();
      openPanel(hd.getAttribute("data-ug-section"), true);
    }, true);
    view.__ugEventsPatched = true;
  }

  function addToolbarButton(grid) {
    if (grid.__ugToolbarBtn && !grid.__ugToolbarBtn.isDestroyed) return;
    let tb = null;
    try {
      const tbs = grid.getDockedItems ? grid.getDockedItems('toolbar[dock="top"]') : [];
      for (const t of tbs) {
        if (t && t.down && t.down("#btn-manage-tags")) { tb = t; break; }
      }
    } catch (e) { tb = null; }
    if (!tb) return;
    try {
      const anchor = tb.down("#btn-manage-tags");
      const idx = anchor && tb.items ? tb.items.indexOf(anchor) : -1;
      tb.insert(idx >= 0 ? idx + 1 : tb.items.getCount(), {
        xtype: "button",
        itemId: "ug-btn-sections",
        text: "Секции",
        tooltip: "Секции правил межсетевого экрана",
        handler: function () { togglePanel(); }
      });
      grid.__ugToolbarBtn = tb.down("#ug-btn-sections") || null;
    } catch (e) { console.warn("[UG Sections] toolbar button", e); }
  }

  function ensureUgMenuItems(grid) {
    if (!grid.menu || grid.__ugMenuRoot && !grid.__ugMenuRoot.isDestroyed) return;
    try {
      const sep = window.Ext.create("Ext.menu.Separator");
      const root = window.Ext.create("Ext.menu.Item", {
        text: "Секции правил",
        menu: { items: [] }
      });
      grid.menu.add([sep, root]);
      grid.__ugMenuRoot = root;
    } catch (e) { console.warn("[UG Sections] menu items", e); }
  }
  function refreshUgMenuItems(grid) {
    const root = grid.__ugMenuRoot;
    if (!root || root.isDestroyed || !root.menu) return;
    const sub = root.menu;
    try { sub.removeAll(true); } catch (e) { /* ignore */ }
    const recs = getSelectedAssignableRecords();
    const guids = recs.map((r) => String(r.get("guid")));
    const assignedAny = guids.some((g) => {
      const sid = state.assignments[g];
      return sid && getSection(sid);
    });
    try { root.setText("Секции правил" + (guids.length ? " (выбрано: " + guids.length + ")" : "")); } catch (e) { /* ignore */ }
    const items = [];
    for (const sec of state.sections) {
      items.push({
        text: "Назначить: " + sec.name,
        disabled: !guids.length,
        handler: () => {
          assignGuids(guids, sec.id);
          toast("Назначено правил: " + guids.length + " → «" + sec.name + "»");
        }
      });
    }
    if (state.sections.length) items.push({ xtype: "menuseparator" });
    items.push({
      text: "Создать секцию из выделенных…",
      disabled: !guids.length,
      handler: () => createSectionFromSelection()
    });
    items.push({
      text: "Убрать из секции",
      disabled: !assignedAny,
      handler: () => { unassignGuids(guids); toast("Правила убраны из секций"); }
    });
    items.push({ xtype: "menuseparator" });
    items.push({ text: "Открыть панель секций", handler: () => openPanel() });
    items.push({
      text: "Свернуть все секции",
      disabled: !state.sections.length,
      handler: () => collapseAll(true)
    });
    items.push({
      text: "Развернуть все секции",
      disabled: !state.sections.length,
      handler: () => collapseAll(false)
    });
    try { sub.add(items); } catch (e) { console.warn("[UG Sections] menu build", e); }
  }
  function installContextMenu(grid) {
    if (grid.__ugMenuPatched) return;
    try {
      const origInit = grid.initMenu.bind(grid);
      const origShow = grid.showContextMenu ? grid.showContextMenu.bind(grid) : null;
      grid.initMenu = function (cfg) {
        const had = !!(this.menu && !this.menu.isDestroyed);
        origInit(cfg);
        if (!had && this.menu) ensureUgMenuItems(this);
      };
      grid.showContextMenu = function (e) {
        try {
          this.initMenu();
          if (this.menu && this.menu.isMenu) {
            ensureUgMenuItems(this);
            refreshUgMenuItems(this);
            const xy = (e && typeof e.getXY === "function") ? e.getXY() : [0, 0];
            this.menu.showAt(xy[0], xy[1]);
            this.menu.focus();
            return;
          }
        } catch (err) { console.warn("[UG Sections] showContextMenu", err); }
        if (origShow) origShow(e);
      };
      grid.__ugMenuPatched = true;
    } catch (e) { console.warn("[UG Sections] context menu", e); }
  }

  function attachSelectionListener(grid) {
    if (grid.__ugSmPatched) return;
    try {
      const sm = grid.getSelectionModel();
      if (!sm) return;
      sm.on("selectionchange", function () { updateSelectionUi(); });
      grid.__ugSmPatched = true;
    } catch (e) { /* ignore */ }
  }
  function attachStoreLoadListener(store) {
    if (store.__ugLoadPatched) return;
    try {
      store.on("load", function () {
        if (ctx && ctx.store === store) {
          invalidateSectionFirstIndexMap();
          patchGrouper(store);
          updateSelectionUi();
          if (hasCollapsedSections()) {
            setTimeout(function () {
              if (ctx && ctx.store === store && hasCollapsedSections()) refreshGrid();
            }, 0);
          }
        }
      });
      try { store.on("pageadd", invalidateSectionFirstIndexMap); } catch (e) { /* ignore */ }
      try { store.on("pageremove", invalidateSectionFirstIndexMap); } catch (e) { /* ignore */ }
      try { store.on("clear", invalidateSectionFirstIndexMap); } catch (e) { /* ignore */ }
      store.__ugLoadPatched = true;
    } catch (e) { /* ignore */ }
  }

  function attachGrid(grid) {
    const store = grid.getStore();
    const view = grid.getView();
    if (!store || !view) return false;
    const feature = findPositionGrouping(grid, view);
    if (!feature) return false;
    ctx = { grid, store, view, feature };
    patchGrouper(store);
    patchFeature(feature);
    patchRowClass(view);
    patchViewEvents(view);
    patchDragDrop(view);
    addToolbarButton(grid);
    installContextMenu(grid);
    attachSelectionListener(grid);
    attachStoreLoadListener(store);
    if (storeLoaded) { try { maybeInitContextProfile(true); } catch (e) { /* ignore */ } }
    refreshGrid();
    updateSelectionUi();
    return true;
  }

  // ------------------------------------------------------------------ свёрнутые секции и BufferedStore
  // ExtJS Grouping не поддерживает сворачивание групп в BufferedStore: CSS-скрытие
  // строк ломает расчёт диапазонов BufferedRenderer (правила пропадают при
  // прокрутке и после разворачивания). Пока есть свёрнутые секции, загружаем все
  // страницы BufferedStore и переводим BufferedRenderer в режим отображения всех
  // строк; тогда скрытые строки просто не занимают место в таблице, а скролл и
  // разворачивание работают штатно. Когда свёрнутых секций нет — возвращаем
  // обычную буферизацию.
  function hasCollapsedSections() {
    try {
      return state.sections.some((s) => !!(s && s.collapsed && countAssigned(s.id) > 0));
    } catch (e) {
      try { return state.sections.some((s) => !!(s && s.collapsed)); } catch (e2) { return false; }
    }
  }

  function captureViewAnchor(view) {
    try {
      const sc = view.getEl().dom;
      if (!sc) return null;
      const scTop = sc.getBoundingClientRect().top;
      const rows = sc.querySelectorAll("tr.x-grid-row");
      for (const n of rows) {
        const r = n.getBoundingClientRect();
        if (r.height > 1 && r.bottom > scTop + 1) {
          const rec = view.getRecord(n);
          if (rec) return { rec: rec, offset: r.top - scTop };
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function restoreAnchorFull(view, anchor, savedScrollTop) {
    try {
      const sc = view.getEl().dom;
      if (!sc) return;
      if (anchor && anchor.rec) {
        const node = view.getNode(anchor.rec);
        if (node) {
          const r = node.getBoundingClientRect();
          if (r.height > 1) {
            const scTop = sc.getBoundingClientRect().top;
            const delta = (r.top - scTop) - anchor.offset;
            if (Math.abs(delta) > 1) sc.scrollTop = Math.max(0, sc.scrollTop + delta);
            return;
          }
        }
      }
      if (typeof savedScrollTop === "number" && isFinite(savedScrollTop)) {
        sc.scrollTop = Math.max(0, Math.min(savedScrollTop, sc.scrollHeight - sc.clientHeight));
      }
    } catch (e) { /* ignore */ }
  }

  function ensureStorePage(store, page) {
    return new Promise((resolve) => {
      let cached = false;
      try { cached = !!(store.pageCached && store.pageCached(page)); } catch (e) { cached = false; }
      if (cached) { resolve(true); return; }
      let done = false;
      let timer = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try { store.un("prefetch", onPrefetch); } catch (e) { /* ignore */ }
        resolve(!!ok);
      };
      const onPrefetch = function (s, records, successful, operation) {
        let pg = null;
        try { pg = operation && (typeof operation.getPage === "function" ? operation.getPage() : operation.page); } catch (e) { pg = null; }
        if (Number(pg) !== Number(page)) return;
        let ok = successful !== false;
        try { if (store.pageCached && store.pageCached(page)) ok = true; } catch (e) { /* ignore */ }
        finish(ok);
      };
      try { store.on("prefetch", onPrefetch); } catch (e) { /* ignore */ }
      timer = setTimeout(() => {
        let ok = false;
        try { ok = !!(store.pageCached && store.pageCached(page)); } catch (e) { ok = false; }
        finish(ok);
      }, 12000);
      let pending = false;
      try { pending = !!(store.pagePending && store.pagePending(page)); } catch (e) { pending = false; }
      if (!pending) {
        try { store.prefetchPage(page); } catch (e) { finish(false); }
      }
    });
  }

  async function ensureAllStorePages(store) {
    if (!store || !store.isBufferedStore) return true;
    let total = 0;
    try { total = (typeof store.getTotalCount === "function") ? store.getTotalCount() : store.getCount(); } catch (e) { total = 0; }
    total = Number(total) || 0;
    const pageSize = Number(store.pageSize) || 100;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    try {
      const data = store.getData && store.getData();
      if (data) {
        if (fullRenderOrigMaxSize == null) {
          fullRenderOrigMaxSize = (typeof data.maxSize === "number") ? data.maxSize : null;
        }
        if (typeof data.setMaxSize === "function") {
          data.setMaxSize(Math.max(pages + 2, fullRenderOrigMaxSize || 0));
        }
      }
    } catch (e) { /* ignore */ }
    const missing = [];
    for (let p = 1; p <= pages; p++) {
      let cached = false;
      try { cached = !!(store.pageCached && store.pageCached(p)); } catch (e) { cached = false; }
      if (!cached) missing.push(p);
    }
    if (!missing.length) return true;
    const results = await Promise.all(missing.map((p) => ensureStorePage(store, p)));
    return results.every(Boolean);
  }

  function applyFullRenderMode(store, view) {
    const br = view && view.bufferedRenderer;
    if (!br) return false;
    if (!br.__ugOrigOnViewResize) {
      br.__ugOrigOnViewResize = br.onViewResize;
      br.onViewResize = function (cmp) {
        if (br.__ugFullRender) {
          let total = 0;
          try { total = this.store ? this.store.getCount() : 0; } catch (e) { total = 0; }
          const sz = Math.max(1, Number(total) || 0) + 10;
          this.viewSize = sz;
          try { if (this.store && this.store.isBufferedStore) this.store.setViewSize(sz); } catch (e) { /* ignore */ }
          try { if (cmp && cmp.el && cmp.el.dom) this.viewClientHeight = cmp.el.dom.clientHeight; } catch (e) { /* ignore */ }
          return sz;
        }
        return br.__ugOrigOnViewResize.apply(this, arguments);
      };
    }
    br.__ugFullRender = true;
    let total = 0;
    try { total = store.getCount(); } catch (e) { total = 0; }
    const size = Math.max(1, Number(total) || 0) + 10;
    br.viewSize = size;
    try { store.setViewSize(size); } catch (e) { /* ignore */ }
    return true;
  }

  function restoreBufferedRenderMode(view) {
    const br = view && view.bufferedRenderer;
    if (!br) return;
    const wasFull = !!br.__ugFullRender;
    br.__ugFullRender = false;
    if (br.__ugOrigOnViewResize) {
      try { br.onViewResize = br.__ugOrigOnViewResize; } catch (e) { /* ignore */ }
      br.__ugOrigOnViewResize = null;
    }
    if (wasFull) {
      try {
        const h = br.viewClientHeight || (view.getHeight && view.getHeight()) || 600;
        const rh = br.rowHeight || 30;
        const normal = Math.max(1, Math.ceil(h / rh)) + (br.trailingBufferZone || 0) + (br.leadingBufferZone || 0);
        br.viewSize = normal;
        if (ctx && ctx.store && ctx.store.isBufferedStore) ctx.store.setViewSize(normal);
      } catch (e) { /* ignore */ }
    }
    try {
      if (fullRenderOrigMaxSize != null && ctx && ctx.store && ctx.store.getData) {
        const data = ctx.store.getData();
        if (data && typeof data.setMaxSize === "function") data.setMaxSize(fullRenderOrigMaxSize);
      }
    } catch (e) { /* ignore */ }
    fullRenderOrigMaxSize = null;
  }

  function refreshGrid() {
    if (!ctx || !ctx.grid || ctx.grid.isDestroyed) return;
    const view = ctx.view;
    const store = ctx.store;
    const seq = ++gridRefreshSeq;
    invalidateSectionFirstIndexMap();
    updateSectionRowStyles();
    if (!hasCollapsedSections()) {
      const wasFull = !!(view.bufferedRenderer && view.bufferedRenderer.__ugFullRender);
      const anchor = wasFull ? captureViewAnchor(view) : null;
      restoreBufferedRenderMode(view);
      try { view.refresh(); } catch (e) { console.warn("[UG Sections] refresh failed", e); }
      if (wasFull && anchor && anchor.rec && view.bufferedRenderer) {
        try { view.bufferedRenderer.scrollTo(anchor.rec, false); } catch (e) { /* ignore */ }
      }
      return;
    }
    (async () => {
      try {
        let ok = true;
        try { ok = await ensureAllStorePages(store); } catch (e) { ok = false; }
        if (seq !== gridRefreshSeq) return;
        if (!ctx || ctx.grid.isDestroyed || ctx.store !== store) return;
        if (!hasCollapsedSections()) {
          restoreBufferedRenderMode(view);
          try { view.refresh(); } catch (e) { /* ignore */ }
          return;
        }
        if (!ok) {
          toast("Не удалось загрузить все правила для свёрнутой секции");
          restoreBufferedRenderMode(view);
          try { view.refresh(); } catch (e) { /* ignore */ }
          return;
        }
        const anchor = captureViewAnchor(view);
        let savedScroll = 0;
        try { savedScroll = view.getEl().dom.scrollTop; } catch (e) { savedScroll = 0; }
        applyFullRenderMode(store, view);
        const br = view.bufferedRenderer;
        const finishFullRender = () => {
          if (!br || !br.__ugFullRender) return;
          try { br.bodyTop = 0; br.setBodyTop(0); } catch (e) { /* ignore */ }
          restoreAnchorFull(view, anchor, savedScroll);
        };
        try {
          if (br && typeof br.refreshView === "function") {
            br.nextRefreshStartIndex = 0;
            br.refreshView(0);
          } else {
            view.refresh();
          }
        } catch (e) { console.warn("[UG Sections] full refresh failed", e); }
        finishFullRender();
        setTimeout(() => { if (seq === gridRefreshSeq) finishFullRender(); }, 50);
      } catch (e) {
        console.warn("[UG Sections] refresh (full render) failed", e);
      }
    })();
  }

  // ------------------------------------------------------------------ drag & drop: назначение правил секциям
  function setDropHover(hdr) {
    document.querySelectorAll(".ug-section-hd.ug-drop-target").forEach((el) => { if (el !== hdr) el.classList.remove("ug-drop-target"); });
    if (hdr) hdr.classList.add("ug-drop-target");
  }
  function clearDropHover() {
    document.querySelectorAll(".ug-section-hd.ug-drop-target").forEach((el) => el.classList.remove("ug-drop-target"));
  }
  // Прокси-индикатор Ext выставляет статус по результату notifyOver, но
  // UserGate в своём afterDragOver дополнительно красит его в «запрещено»
  // (у консоли своя логика перестановки правил). Для заголовка секции
  // принудительно возвращаем зелёный статус, в том числе после afterDragOver.
  function setProxyDropAllowed(dragCurrent) {
    const proxy = dragCurrent && dragCurrent.proxy;
    if (!proxy) return;
    try {
      if (typeof proxy.setStatus === "function") proxy.setStatus("x-dd-drop-ok");
    } catch (e) { /* ignore */ }
    try {
      if (proxy.el && typeof proxy.el.removeCls === "function") proxy.el.removeCls("x-dd-drop-nodrop");
      if (proxy.el && typeof proxy.el.addCls === "function") proxy.el.addCls("x-dd-drop-ok");
    } catch (e) { /* ignore */ }
    try { proxy.dropStatus = "x-dd-drop-ok"; } catch (e) { /* ignore */ }
  }
  function patchDragDrop(view) {
    if (view.__ugDnDPatched) return true;
    let plugin = null;
    try {
      const list = (view.plugins || []).concat(view.ownerCt && view.ownerCt.plugins || []);
      for (const p of list) {
        if (p && p.dropZone && p.dragZone) { plugin = p; break; }
      }
    } catch (e) { plugin = null; }
    const dz = plugin && plugin.dropZone;
    if (!dz || typeof dz.notifyOver !== "function" || typeof dz.notifyDrop !== "function") return false;
    const dragZone = plugin.dragZone;
    if (dragZone && typeof dragZone.afterDragOver === "function" && !dragZone.__ugAfterDragOverPatched) {
      const origAfterDragOver = dragZone.afterDragOver;
      dragZone.afterDragOver = function () {
        const ret = origAfterDragOver.apply(this, arguments);
        try {
          if (document.querySelector(".ug-section-hd.ug-drop-target")) setProxyDropAllowed(this);
        } catch (e) { /* ignore */ }
        return ret;
      };
      dragZone.__ugAfterDragOverPatched = true;
    }
    const origNotifyOver = dz.notifyOver;
    const origNotifyDrop = dz.notifyDrop;
    const origNotifyOut = dz.notifyOut;
    dz.notifyOver = function (dragCurrent, e, data) {
      let hdr = null;
      try { hdr = e && typeof e.getTarget === "function" ? e.getTarget(".ug-section-hd") : null; } catch (err) { hdr = null; }
      if (hdr) {
        const secId = hdr.getAttribute("data-ug-section");
        if (secId && getSection(secId)) {
          setDropHover(hdr);
          setProxyDropAllowed(dragCurrent);
          try { if (this.indicator) this.indicator.hide(); } catch (err) { /* ignore */ }
          this.valid = false;
          this.lastOverNode = null;
          this.overRecord = null;
          this.currentPosition = null;
          return this.dropAllowed;
        }
      }
      clearDropHover();
      return origNotifyOver.apply(this, arguments);
    };
    dz.notifyDrop = function (dragCurrent, e, data) {
      let hdr = null;
      try { hdr = e && typeof e.getTarget === "function" ? e.getTarget(".ug-section-hd") : null; } catch (err) { hdr = null; }
      clearDropHover();
      if (hdr) {
        const secId = hdr.getAttribute("data-ug-section");
        const sec = secId ? getSection(secId) : null;
        const d = arguments[2];
        const recs = (d && (d.records || d.selections)) || [];
        const assignable = recs.filter(isAssignableRecord);
        const guids = assignable.map((r) => String(r.get("guid")));
        if (sec && guids.length) {
          const skipped = recs.length - guids.length;
          assignGuids(guids, sec.id);
          toast("Назначено правил: " + guids.length + " → «" + sec.name + "»" + (skipped > 0 ? " (пропущено нелокальных: " + skipped + ")" : ""));
        } else if (recs.length) {
          toast("В секции можно назначать только локальные правила");
        } else {
          toast("Не удалось определить перетаскиваемые правила");
        }
        try {
          this.valid = false; this.lastOverNode = null; this.overRecord = null; this.currentPosition = null;
          if (this.indicator) this.indicator.hide();
          if (dragCurrent && dragCurrent.proxy) {
            setProxyDropAllowed(dragCurrent);
            if (typeof dragCurrent.proxy.hide === "function") dragCurrent.proxy.hide();
          }
        } catch (err) { /* ignore */ }
        return true;
      }
      return origNotifyDrop.apply(this, arguments);
    };
    if (typeof origNotifyOut === "function") {
      dz.notifyOut = function () {
        clearDropHover();
        return origNotifyOut.apply(this, arguments);
      };
    }
    if (!window.__ugDropCleanupInstalled) {
      window.__ugDropCleanupInstalled = true;
      document.addEventListener("mouseup", function () { setTimeout(clearDropHover, 0); }, true);
      document.addEventListener("keydown", function (e) { if (e.key === "Escape") clearDropHover(); }, true);
    }
    view.__ugDnDPatched = true;
    return true;
  }

  // ------------------------------------------------------------------ экспорт / импорт секций (JSON)
  function fileStamp(prefix, ext) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
    const host = (location.hostname || "usergate").replace(/[^A-Za-z0-9.-]/g, "_");
    return prefix + "-" + host + "-" + stamp + "." + ext;
  }
  function downloadFile(filename, content, mime) {
    try {
      const blob = new Blob([content], { type: mime || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 4000);
    } catch (e) {
      console.warn("[UG Sections] download", e);
      toast("Не удалось сохранить файл");
    }
  }
  function buildExportData() {
    const prof = activeProfile();
    return {
      format: "usergate-rule-sections",
      version: 1,
      exportedAt: new Date().toISOString(),
      source: location.origin,
      profileName: prof ? prof.name : "",
      sections: state.sections.map((s) => ({ id: s.id, name: s.name, color: s.color, collapsed: !!s.collapsed })),
      assignments: Object.assign({}, state.assignments)
    };
  }
  function exportSectionsJson() {
    if (!state.sections.length && !Object.keys(state.assignments).length) {
      toast("Секций пока нет — экспортировать нечего");
      return;
    }
    const data = buildExportData();
    downloadFile(fileStamp("usergate-sections", "json"), JSON.stringify(data, null, 2), "application/json");
    toast("Файл секций" + (data.profileName ? " профиля «" + data.profileName + "»" : "") + " сохранён: секций — " + data.sections.length + ", назначений — " + Object.keys(data.assignments).length);
  }
  function pickImportFile() {
    const p = ensurePanel();
    const inp = p.querySelector("[data-ug-import-file]");
    if (!inp) return;
    try { inp.value = ""; } catch (e) { /* ignore */ }
    inp.click();
  }
  function normalizeImportPayload(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (!Array.isArray(raw.sections)) return null;
    const out = { sections: [], assignments: {} };
    const seenIds = new Set();
    for (const s of raw.sections) {
      if (!s || typeof s !== "object") continue;
      let id = (s.id != null && String(s.id)) || newSectionId();
      while (seenIds.has(id)) id = newSectionId();
      seenIds.add(id);
      const nm = (typeof s.name === "string" && s.name.trim()) ? s.name.trim().slice(0, 120) : DEFAULT_NAME;
      const color = /^#[0-9a-fA-F]{6}$/.test(String(s.color || "")) ? String(s.color) : PALETTE[out.sections.length % PALETTE.length];
      out.sections.push({ id: id, name: nm, color: color, collapsed: !!s.collapsed });
    }
    if (raw.assignments && typeof raw.assignments === "object") {
      for (const [guid, sid] of Object.entries(raw.assignments)) {
        if (typeof guid === "string" && guid && seenIds.has(String(sid))) out.assignments[guid] = String(sid);
      }
    }
    return out;
  }
  function applyImportPayload(payload) {
    const idMap = {};
    let sectionsAdded = 0, assignmentsApplied = 0;
    for (const s of payload.sections) {
      const target = getSection(s.id);
      if (target) {
        target.name = s.name;
        target.color = s.color;
        target.collapsed = !!s.collapsed;
        idMap[s.id] = target.id;
        continue;
      }
      const byName = state.sections.find((x) => x.name === s.name);
      if (byName) {
        byName.color = s.color;
        byName.collapsed = !!s.collapsed;
        idMap[s.id] = byName.id;
        continue;
      }
      state.sections.push({ id: s.id, name: s.name, color: s.color, collapsed: !!s.collapsed });
      idMap[s.id] = s.id;
      sectionsAdded++;
    }
    for (const [guid, sid] of Object.entries(payload.assignments)) {
      const mapped = idMap[sid];
      if (mapped && getSection(mapped)) {
        state.assignments[guid] = mapped;
        assignmentsApplied++;
      }
    }
    return { sections: sectionsAdded, assignments: assignmentsApplied };
  }
  async function handleImportFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast("Файл слишком большой (ожидается JSON до 5 МБ)"); return; }
    let text;
    try { text = await file.text(); } catch (e) { toast("Не удалось прочитать файл"); return; }
    let raw;
    try { raw = JSON.parse(text); } catch (e) { toast("Файл не является корректным JSON"); return; }
    const payload = normalizeImportPayload(raw);
    if (!payload) { toast("Неизвестный формат файла секций"); return; }
    const curProf = activeProfile();
    const fileProf = (typeof raw.profileName === "string" && raw.profileName.trim()) ? raw.profileName.trim() : "";
    let where = "в текущий профиль" + (curProf ? " «" + curProf.name + "»" : "");
    if (fileProf && (!curProf || fileProf !== curProf.name)) where += " (в файле профиль «" + fileProf + "»)";
    const ok = await showConfirm({
      title: "Импорт секций",
      text: "Импортировать секции " + where + "? Найдено секций: " + payload.sections.length
        + ", назначений: " + Object.keys(payload.assignments).length
        + ". Секции с тем же названием будут объединены, назначения для совпадающих правил — заменены.",
      okText: "Импортировать"
    });
    if (!ok) return;
    const res = applyImportPayload(payload);
    saveState();
    refreshGrid();
    if (panelOpenWanted) renderPanel(); else updateSelectionUi();
    toast("Импортировано: новых секций — " + res.sections + ", назначений — " + res.assignments);
  }

  // ------------------------------------------------------------------ выгрузка правил в HTML
  const RULE_ACTION_LABELS = { accept: "Разрешить", drop: "Запретить", reject: "Отклонить" };

  function tupleName(v) {
    if (v == null) return "";
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const x = v[i];
        if (typeof x === "string" && x.trim()) return x.trim();
        if (typeof x === "number" && x !== 0) return String(x);
      }
      return "";
    }
    if (typeof v === "object") return String(v.name || v.value || v.title || v.id || "");
    return String(v);
  }
  function renderList(arr, anyLabel) {
    if (!Array.isArray(arr) || !arr.length) return '<span class="ug-muted">' + escHtml(anyLabel || "Любой") + "</span>";
    const parts = arr.map(tupleName).filter(Boolean);
    if (!parts.length) return '<span class="ug-muted">' + escHtml(anyLabel || "Любой") + "</span>";
    return parts.map((p) => '<span class="ug-chip">' + escHtml(p) + "</span>").join(" ");
  }
  function tupleNamesText(arr) {
    if (!Array.isArray(arr)) return "";
    return arr.map(tupleName).filter(Boolean).join(" ");
  }
  function withNeg(html, negate) {
    return negate ? '<span class="ug-neg" title="Исключая">не</span> ' + html : html;
  }
  function profileName(v) {
    if (!v) return "";
    if (Array.isArray(v)) {
      if (!v.length || !v[0]) return "";
      const name = (v[1] != null && v[1] !== true && v[1] !== false) ? v[1] : v[0];
      return typeof name === "string" ? name : String(name);
    }
    if (typeof v === "object") return String(v.name || "");
    return typeof v === "string" ? v : "";
  }
  function renderTags(tags) {
    if (!Array.isArray(tags) || !tags.length) return '<span class="ug-muted">—</span>';
    return tags.map((t) => {
      if (t && typeof t === "object") {
        const name = t.name || t.text || tupleName(t);
        const rawColor = String(t.html_color || t.color || "");
        const style = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? ' style="--tag-color:' + escAttr(rawColor) + '"' : "";
        return '<span class="ug-tag"' + style + ">" + escHtml(name) + "</span>";
      }
      return '<span class="ug-tag">' + escHtml(String(t)) + "</span>";
    }).join(" ");
  }
  function pluralRu(n, forms) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }
  function geoCodeLabel(code) {
    try {
      const st = window.Ext && Ext.StoreManager && Ext.StoreManager.lookup("main-geoip-countries-store");
      if (st && typeof st.findRecord === "function") {
        const rec = st.findRecord("code", code);
        if (rec && rec.get("name")) return rec.get("name");
      }
    } catch (e) { /* ignore */ }
    return String(code || "");
  }
  function renderObjectBlock(id, name, objMap) {
    const obj = objMap && objMap[String(id)];
    let meta = "";
    let body = "";
    if (!obj) {
      body = '<span class="ug-obj-note">объект не найден в списке</span>';
    } else if (obj.unavailable) {
      body = '<span class="ug-obj-note">содержимое недоступно' + (obj.error ? " (" + escHtml(obj.error) + ")" : "") + "</span>";
    } else {
      const items = obj.items || [];
      const total = (typeof obj.total === "number") ? obj.total : items.length;
      meta = '<span class="ug-obj-count">' + total + " " + pluralRu(total, ["адрес", "адреса", "адресов"]) + "</span>";
      if (!items.length) {
        body = '<span class="ug-obj-note">список пуст</span>';
      } else {
        const chips = items.map((v) => '<span class="ug-ip">' + escHtml(v) + "</span>").join(" ");
        if (items.length > 12) {
          const cntTxt = items.length + (total > items.length ? " из " + total : "");
          body = '<details class="ug-obj-details"><summary>Показать адреса (' + cntTxt + ')</summary><div class="ug-obj-items">' + chips + "</div></details>";
        } else {
          body = '<div class="ug-obj-items">' + chips + "</div>";
        }
      }
    }
    return '<div class="ug-obj"><div class="ug-obj-head"><span class="ug-obj-name">' + escHtml(name) + "</span>" + meta + "</div>" + body + "</div>";
  }
  function renderAddressList(arr, negate, objMap) {
    if (!Array.isArray(arr) || !arr.length) return '<span class="ug-muted">Любой</span>';
    const blocks = [];
    for (const tuple of arr) {
      if (Array.isArray(tuple)) {
        const type = tuple[0];
        if (type === "list_id") {
          const id = tuple[1];
          const name = (tuple[2] != null && tuple[2] !== false) ? String(tuple[2]) : ("Список #" + id);
          blocks.push(renderObjectBlock(id, name, objMap));
        } else if (type === "geoip_code") {
          blocks.push('<span class="ug-chip ug-geo" title="GeoIP">GeoIP: ' + escHtml(geoCodeLabel(tuple[1])) + "</span>");
        } else if (type === "ip" || type === "mac") {
          const val = tuple[1] != null ? tuple[1] : tupleName(tuple);
          blocks.push('<span class="ug-chip">' + escHtml(String(val)) + "</span>");
        } else {
          const nm = tupleName(tuple);
          if (nm) blocks.push('<span class="ug-chip">' + escHtml(nm) + "</span>");
        }
      } else {
        const nm = tupleName(tuple);
        if (nm) blocks.push('<span class="ug-chip">' + escHtml(nm) + "</span>");
      }
    }
    if (!blocks.length) return '<span class="ug-muted">Любой</span>';
    return withNeg(blocks.join(" "), negate);
  }
  function addrSearchText(arr, objMap) {
    if (!Array.isArray(arr)) return "";
    const parts = [];
    for (const tuple of arr) {
      if (Array.isArray(tuple)) {
        const type = tuple[0];
        if (type === "list_id") {
          const id = tuple[1];
          if (tuple[2] != null) parts.push(String(tuple[2]));
          const obj = objMap && objMap[String(id)];
          if (obj && Array.isArray(obj.items)) for (const v of obj.items) parts.push(String(v));
        } else if (type === "geoip_code") {
          parts.push(String(tuple[1]), geoCodeLabel(tuple[1]));
        } else {
          parts.push(tupleName(tuple));
        }
      } else parts.push(tupleName(tuple));
    }
    return parts.filter(Boolean).join(" ");
  }

  function collectListIds(rules) {
    const ids = new Map();
    const addField = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const t of arr) {
        if (Array.isArray(t) && t[0] === "list_id" && t[1] != null && t[1] !== false && t[1] !== "") {
          const key = String(t[1]);
          if (!ids.has(key)) ids.set(key, t[1]);
        }
      }
    };
    for (const r of rules) {
      addField(r.src_ips);
      addField(r.dst_ips);
    }
    return Array.from(ids.values());
  }
  function eaRequest(opts) {
    return new Promise((resolve, reject) => {
      const EA = window.Entensys && window.Entensys.Ajax;
      if (!EA || typeof EA.request !== "function") {
        reject(new Error("API консоли UserGate недоступно"));
        return;
      }
      try {
        EA.request(Object.assign({}, opts, {
          success: function (resp) { resolve(resp || {}); },
          failure: function (err) {
            if (err && typeof err === "object") {
              if (Number(err.errorCode) === 2010) { reject(new Error("встроенный список")); return; }
              const msg = err.error || (err.errorCode != null ? "код " + err.errorCode : "ошибка запроса");
              reject(new Error(String(msg)));
            } else {
              reject(new Error("ошибка запроса"));
            }
          }
        }));
      } catch (e) { reject(e); }
    });
  }
  async function fetchListItems(listId) {
    const all = [];
    let total = null;
    const limit = 100;
    for (let page = 1, guard = 0; guard < 200; page++, guard++) {
      let resp;
      try {
        resp = await eaRequest({
          controller: "networks",
          action: "AddressesList",
          method: "POST",
          params: { list_id: listId, page: page, start: (page - 1) * limit, limit: limit }
        });
      } catch (e) {
        return { items: [], total: 0, unavailable: true, error: (e && e.message) || "ошибка" };
      }
      const items = Array.isArray(resp.items) ? resp.items : [];
      if (typeof resp.total === "number") total = resp.total;
      for (const it of items) {
        let v = "";
        if (it && typeof it === "object") {
          if (it.value != null) v = String(it.value);
          else if (it.name != null) v = String(it.name);
          else if (it.address != null) v = String(it.address);
        } else if (it != null) {
          v = String(it);
        }
        if (v) all.push(v);
      }
      const expected = (total != null) ? total : all.length;
      if (!items.length || all.length >= expected) break;
    }
    return {
      items: all,
      total: (total != null ? total : all.length),
      unavailable: false,
      truncated: total != null && all.length < total
    };
  }
  async function fetchNetworkObjects(ids) {
    const out = {};
    const queue = ids.slice();
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        out[String(id)] = await fetchListItems(id);
      }
    };
    const workers = [];
    for (let i = 0; i < Math.min(4, queue.length); i++) workers.push(worker());
    await Promise.all(workers);
    return out;
  }

  function buildRuleRowHtml(r, objMap) {
    const disabled = r.enabled === false;
    const inactive = r.active === false;
    const isDefault = r.id === -1 || !r.position_layer;
    const action = String(r.action || "");
    const actionLabel = RULE_ACTION_LABELS[action] || action || "—";
    const actionCls = action === "accept" ? "act-accept" : (action === "drop" ? "act-drop" : "act-other");
    const badges = [];
    if (disabled) badges.push('<span class="ug-badge badge-off">Отключено</span>');
    if (inactive) badges.push('<span class="ug-badge badge-warn">Неактивно по расписанию</span>');
    if (isDefault) badges.push('<span class="ug-badge badge-default">По умолчанию</span>');
    const nameText = r.name || (isDefault ? "Блокировать всё" : "Без названия");
    const nameHtml = escHtml(nameText) + (badges.length ? " " + badges.join(" ") : "");
    const descHtml = r.description ? '<div class="ug-desc">' + escHtml(String(r.description)).replace(/\n/g, "<br>") + "</div>" : "";
    const srcZones = renderList(r.src_zones, "Любая");
    const srcIps = renderAddressList(r.src_ips, r.src_ips_negate, objMap);
    const dstZones = renderList(r.dst_zones, "Любая");
    const dstIps = renderAddressList(r.dst_ips, r.dst_ips_negate, objMap);
    const users = renderList(r.users, "Любой");
    const services = withNeg(renderList(r.services, "Любой"), r.services_negate);
    const prof = [];
    const l7 = profileName(r.l7_profile);
    if (l7) prof.push('<div class="ug-cell-line"><span class="ug-cell-lbl">Приложения:</span> ' + escHtml(l7) + "</div>");
    const ips = profileName(r.ips_profile);
    if (ips) prof.push('<div class="ug-cell-line"><span class="ug-cell-lbl">СОВ:</span> ' + escHtml(ips) + "</div>");
    if (Array.isArray(r.hip_profiles) && r.hip_profiles.length) prof.push('<div class="ug-cell-line"><span class="ug-cell-lbl">HIP:</span> ' + renderList(r.hip_profiles, "—") + "</div>");
    if (Array.isArray(r.time_restrictions) && r.time_restrictions.length) prof.push('<div class="ug-cell-line"><span class="ug-cell-lbl">Время:</span> ' + renderList(r.time_restrictions, "—") + "</div>");
    const scenario = profileName(r.scenario_rule_id);
    if (scenario) prof.push('<div class="ug-cell-line"><span class="ug-cell-lbl">Сценарий:</span> ' + escHtml(scenario) + "</div>");
    const profHtml = prof.length ? prof.join("") : '<span class="ug-muted">—</span>';
    let logHtml = '<span class="ug-muted">Нет</span>';
    if (r.log) logHtml = '<span class="ug-yes">Да</span>' + (r.log_session_start ? ' <span class="ug-muted">(начало сессии)</span>' : "");
    const posText = isDefault ? "—" : (r.position != null ? String(r.position) : "");
    const searchParts = [
      r.name, r.description, actionLabel, posText,
      tupleNamesText(r.src_zones), addrSearchText(r.src_ips, objMap), tupleNamesText(r.dst_zones), addrSearchText(r.dst_ips, objMap),
      tupleNamesText(r.users), tupleNamesText(r.services), tupleNamesText(r.hip_profiles), tupleNamesText(r.time_restrictions),
      l7, ips, scenario, tupleNamesText(r.tags), r.log ? "журналирование да" : "журналирование нет"
    ].filter(Boolean).join(" ").toLowerCase();
    return '<tr class="ug-rule-row' + (disabled ? " ug-row-off" : "") + '" data-search="' + escAttr(searchParts) + '">'
      + '<td class="c-pos">' + escHtml(posText) + "</td>"
      + '<td class="c-name"><div class="ug-rname">' + nameHtml + "</div>" + descHtml + "</td>"
      + '<td class="c-action"><span class="ug-act ' + actionCls + '">' + escHtml(actionLabel) + "</span></td>"
      + '<td class="c-src"><div class="ug-cell-line"><span class="ug-cell-lbl">Зона:</span> ' + srcZones + '</div><div class="ug-cell-line"><span class="ug-cell-lbl">Адрес:</span> ' + srcIps + "</div></td>"
      + '<td class="c-dst"><div class="ug-cell-line"><span class="ug-cell-lbl">Зона:</span> ' + dstZones + '</div><div class="ug-cell-line"><span class="ug-cell-lbl">Адрес:</span> ' + dstIps + "</div></td>"
      + '<td class="c-users">' + users + "</td>"
      + '<td class="c-svc">' + services + "</td>"
      + '<td class="c-prof">' + profHtml + "</td>"
      + '<td class="c-log">' + logHtml + "</td>"
      + '<td class="c-tags">' + renderTags(r.tags) + "</td>"
      + "</tr>";
  }
  function buildRulesHtml(rules, meta, objMap) {
    const gen = (meta && meta.generatedAt) || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const when = gen.getFullYear() + "-" + pad(gen.getMonth() + 1) + "-" + pad(gen.getDate()) + " " + pad(gen.getHours()) + ":" + pad(gen.getMinutes());
    const layerLabelRu = (layer) => layer === "local" ? "Локальные правила"
      : layer === "pre" ? "Предварительные правила"
      : layer === "post" ? "Последующие правила" : "По умолчанию";
    const groups = [];
    for (const rule of rules) {
      const layer = rule.position_layer || "";
      const guid = rule.guid;
      const sid = guid ? (state.assignments[String(guid)] || "") : "";
      const sec = sid ? getSection(sid) : null;
      const secId = sec ? sec.id : "";
      const key = layer + SEP + secId;
      let g = groups[groups.length - 1];
      if (!g || g.key !== key) {
        g = { key: key, layer: layer, secId: secId, sec: sec, rules: [] };
        groups.push(g);
      }
      g.rules.push(rule);
    }
    let body = "";
    let prevLayer = null;
    for (const g of groups) {
      const layerChanged = g.layer !== prevLayer;
      prevLayer = g.layer;
      let headerHtml = "";
      if (g.sec) {
        if (layerChanged) headerHtml += '<div class="ug-layer-label">' + escHtml(layerLabelRu(g.layer)) + "</div>";
        const col = g.sec.color || "#2f80ed";
        headerHtml += '<div class="ug-sec-hd" style="--ug-color:' + escAttr(col) + '">'
          + '<span class="ug-chev">▾</span>'
          + '<span class="ug-sec-dot"></span>'
          + '<span class="ug-sec-title">' + escHtml(g.sec.name) + "</span>"
          + '<span class="ug-sec-count" data-total="' + g.rules.length + '">' + g.rules.length + "</span>"
          + "</div>";
      } else if (layerChanged) {
        headerHtml += '<div class="ug-layer-label">' + escHtml(layerLabelRu(g.layer)) + "</div>";
      } else {
        headerHtml += '<div class="ug-layer-label ug-layer-label-sub">Вне секций</div>';
      }
      body += '<tbody class="' + (g.sec ? "ug-group ug-group-collapsible" : "ug-group") + '" data-sec="' + escAttr(g.secId || "") + '">';
      body += '<tr class="ug-group-row"><td colspan="10">' + headerHtml + "</td></tr>";
      for (const r of g.rules) body += buildRuleRowHtml(r, objMap);
      body += "</tbody>";
    }
    const enabledCount = rules.filter((r) => r.enabled !== false).length;
    const sectionsTotal = new Set(groups.filter((g) => g.sec).map((g) => g.secId)).size;
    const host = location.host || location.origin || "";
    const title = "Правила межсетевого экрана UserGate — " + host;
    const css = `
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      body { margin: 0; background: #f0f3f7; color: #1f2d3d; font: 13px/1.4 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
      .ug-page { max-width: 1700px; margin: 0 auto; padding: 18px 20px 30px; }
      .ug-head { display: flex; flex-wrap: wrap; gap: 12px 24px; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; }
      .ug-head h1 { margin: 0 0 4px; font-size: 20px; line-height: 1.25; color: #16202b; }
      .ug-meta { color: #5b6570; font-size: 12.5px; }
      .ug-meta b { color: #1f2d3d; font-weight: 600; }
      .ug-note { max-width: 520px; font-size: 11.5px; line-height: 1.45; color: #6b7683; background: #fff; border: 1px solid #dfe4e9; border-radius: 5px; padding: 7px 10px; }
      .ug-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 10px; }
      .ug-toolbar input[type=search] { flex: 0 1 420px; min-width: 220px; height: 32px; padding: 4px 10px; border: 1px solid #c3ccd5; border-radius: 4px; font: inherit; background: #fff; color: #1f2d3d; }
      .ug-toolbar input[type=search]:focus { outline: none; border-color: #1677ff; box-shadow: 0 0 0 2px rgba(22,119,255,.18); }
      .ug-toolbar button { height: 32px; padding: 0 12px; border: 1px solid #c3ccd5; border-radius: 4px; background: #fff; color: #1f2d3d; font: inherit; cursor: pointer; }
      .ug-toolbar button:hover { background: #eef3f8; border-color: #9fb0c0; }
      .ug-found { font-size: 12px; color: #5b6570; }
      .ug-table-wrap { background: #fff; border: 1px solid #d5dbe1; border-radius: 6px; box-shadow: 0 2px 8px rgba(15,23,42,.06); overflow: auto; max-height: calc(100vh - 150px); }
      .ug-table { width: 100%; min-width: 1250px; border-collapse: collapse; table-layout: auto; }
      .ug-table thead th { position: sticky; top: 0; z-index: 3; background: #f3f5f8; color: #3d4852; font-weight: 700; font-size: 11.5px; text-align: left; padding: 7px 8px; border-bottom: 1px solid #cfd6dd; white-space: nowrap; }
      .ug-table td { padding: 7px 8px; border-bottom: 1px solid #e7ebef; vertical-align: top; font-size: 12.5px; }
      .ug-table th.c-pos, .ug-table td.c-pos { width: 42px; text-align: right; color: #6b7683; white-space: nowrap; }
      .ug-table th.c-name, .ug-table td.c-name { min-width: 230px; }
      .ug-table th.c-action, .ug-table td.c-action { white-space: nowrap; }
      .ug-table th.c-src, .ug-table td.c-src, .ug-table th.c-dst, .ug-table td.c-dst { min-width: 230px; max-width: 380px; }
      .ug-table th.c-users, .ug-table td.c-users, .ug-table th.c-svc, .ug-table td.c-svc { min-width: 110px; }
      .ug-table th.c-prof, .ug-table td.c-prof { min-width: 170px; }
      .ug-table th.c-log, .ug-table td.c-log { min-width: 80px; }
      .ug-table th.c-tags, .ug-table td.c-tags { min-width: 90px; }
      .ug-group-row td { padding: 7px 8px 4px; background: #f7f9fb; border-bottom: 1px solid #e1e6eb; }
      .ug-layer-label { font-size: 11px; line-height: 14px; font-weight: 700; color: #5b6570; letter-spacing: .2px; margin: 2px 0 4px 2px; }
      .ug-layer-label-sub { color: #98a2ad; font-weight: 600; }
      .ug-sec-hd { display: flex; align-items: center; gap: 6px; height: 30px; line-height: 30px; padding: 0 8px 0 4px; border-radius: 3px; background: #eef3fb; border-left: 4px solid var(--ug-color, #2f80ed); color: #1f2d3d; font-weight: 700; font-size: 13px; user-select: none; }
      .ug-group-collapsible .ug-sec-hd { cursor: pointer; }
      .ug-group-collapsible .ug-sec-hd:hover { background: #e3edfa; }
      .ug-chev { display: inline-flex; align-items: center; justify-content: center; width: 18px; flex: 0 0 18px; font-size: 13px; color: #4a5a6a; transition: transform .12s ease; }
      .ug-sec-dot { width: 10px; height: 10px; border-radius: 50%; flex: 0 0 10px; background: var(--ug-color, #2f80ed); }
      .ug-sec-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ug-sec-count { font-weight: 600; font-size: 11px; line-height: 18px; color: #5b6b7c; background: rgba(0,0,0,.07); border-radius: 9px; padding: 0 7px; }
      tr.ug-rule-row:hover td { background: #fbfdff; }
      tr.ug-row-off td { color: #8a96a3; background: #fafafa; }
      tr.ug-row-off .ug-rname { color: #7b8794; }
      .ug-rname { font-weight: 600; color: #1b2733; }
      .ug-desc { margin-top: 3px; font-size: 11.5px; color: #6b7683; line-height: 1.35; }
      .ug-badge { display: inline-block; font-size: 10px; line-height: 16px; font-weight: 600; padding: 0 6px; border-radius: 8px; white-space: nowrap; vertical-align: 1px; }
      .badge-off { background: #eceff2; color: #5b6570; }
      .badge-warn { background: #fff4e0; color: #a15c00; }
      .badge-default { background: #e8f1ff; color: #1d5bbf; }
      .ug-act { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; font-size: 12px; }
      .ug-act::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
      .act-accept { color: #0f7a3d; }
      .act-drop { color: #c9372c; }
      .act-other { color: #8a6d3b; }
      .ug-cell-line { margin: 0 0 3px; line-height: 1.35; }
      .ug-cell-line:last-child { margin-bottom: 0; }
      .ug-cell-lbl { color: #7b8794; font-size: 11px; }
      .ug-chip { display: inline-block; background: #f1f4f7; border: 1px solid #dde3e9; border-radius: 3px; padding: 0 5px; margin: 1px 2px 1px 0; font-size: 11.5px; line-height: 17px; color: #2a3744; word-break: break-word; }
      .ug-neg { display: inline-block; font-size: 10.5px; font-weight: 700; color: #b42318; background: #fdecea; border-radius: 3px; padding: 0 4px; line-height: 16px; }
      .ug-obj { display: inline-block; width: 100%; margin: 2px 0; padding: 3px 5px; border: 1px solid #e1e7ed; border-radius: 4px; background: #fafcfe; vertical-align: top; }
      .ug-obj-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 6px; }
      .ug-obj-name { font-weight: 600; font-size: 12px; color: #1f2d3d; word-break: break-word; }
      .ug-obj-count { font-size: 10.5px; color: #5b6b7c; background: #eef1f4; border-radius: 8px; padding: 0 5px; line-height: 15px; white-space: nowrap; }
      .ug-obj-note { font-size: 11px; color: #8a96a3; font-style: italic; }
      .ug-obj-items { display: flex; flex-wrap: wrap; gap: 2px 3px; margin-top: 3px; }
      .ug-ip { display: inline-block; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 16px; padding: 0 4px; border-radius: 3px; background: #e9f2ff; border: 1px solid #c9defb; color: #17427a; word-break: break-all; }
      .ug-obj-details { margin-top: 2px; }
      .ug-obj-details summary { cursor: pointer; font-size: 11px; color: #1d5bbf; user-select: none; outline: none; }
      .ug-obj-details summary:hover { text-decoration: underline; }
      .ug-geo { background: #f3eefc; border-color: #dccdf3; }
      .ug-muted { color: #95a0ac; }
      .ug-yes { color: #0f7a3d; font-weight: 600; }
      .ug-tag { display: inline-block; font-size: 11px; line-height: 17px; padding: 0 6px; margin: 1px 2px 1px 0; border-radius: 8px; background: var(--tag-color, #e8edf2); color: #1f2d3d; border: 1px solid rgba(0,0,0,.08); }
      .ug-empty { text-align: center; color: #8a96a3; padding: 26px 10px; }
      .ug-foot { margin-top: 12px; font-size: 11.5px; color: #8a96a3; text-align: right; }
      tbody.ug-collapsed tr.ug-rule-row { display: none; }
      tbody.ug-collapsed .ug-chev { transform: rotate(-90deg); }
      tr.ug-filtered { display: none; }
      tbody.ug-hidden-group { display: none; }
      @media print {
        body { background: #fff; font-size: 10px; }
        .ug-page { max-width: none; padding: 0; }
        .ug-toolbar { display: none; }
        .ug-table-wrap { border: 0; box-shadow: none; max-height: none; overflow: visible; }
        .ug-table thead th { position: static; }
        .ug-table { min-width: 0; }
        .ug-head { margin-bottom: 8px; }
        tbody.ug-collapsed tr.ug-rule-row { display: table-row; }
        tr.ug-rule-row { page-break-inside: avoid; }
      }
    `;
    const js = `
      (function () {
        var rows = Array.prototype.slice.call(document.querySelectorAll("tr.ug-rule-row"));
        var groups = Array.prototype.slice.call(document.querySelectorAll("tbody.ug-group"));
        var input = document.getElementById("ug-q");
        var found = document.getElementById("ug-found");
        function applyFilter() {
          var q = ((input && input.value) || "").trim().toLowerCase();
          var visibleTotal = 0;
          rows.forEach(function (tr) {
            var txt = tr.getAttribute("data-search") || "";
            var match = !q || txt.indexOf(q) !== -1;
            if (match) tr.classList.remove("ug-filtered"); else tr.classList.add("ug-filtered");
            if (match) visibleTotal++;
          });
          groups.forEach(function (tb) {
            var rr = Array.prototype.slice.call(tb.querySelectorAll("tr.ug-rule-row"));
            var vis = 0;
            rr.forEach(function (tr) { if (!tr.classList.contains("ug-filtered")) vis++; });
            if (rr.length && vis === 0) tb.classList.add("ug-hidden-group"); else tb.classList.remove("ug-hidden-group");
            var cnt = tb.querySelector(".ug-sec-count");
            if (cnt) {
              var total = cnt.getAttribute("data-total") || "";
              cnt.textContent = q ? (vis + " из " + total) : total;
            }
          });
          if (found) found.textContent = q ? ("Найдено правил: " + visibleTotal + " из " + rows.length) : "";
        }
        if (input) input.addEventListener("input", applyFilter);
        var table = document.querySelector(".ug-table");
        if (table) {
          table.addEventListener("click", function (e) {
            var hd = e.target && e.target.closest ? e.target.closest(".ug-sec-hd") : null;
            if (!hd) return;
            var tb = hd.closest("tbody");
            if (tb && tb.classList.contains("ug-group-collapsible")) tb.classList.toggle("ug-collapsed");
          });
        }
        var expandBtn = document.getElementById("ug-expand");
        var collapseBtn = document.getElementById("ug-collapse");
        if (expandBtn) expandBtn.addEventListener("click", function () { groups.forEach(function (tb) { tb.classList.remove("ug-collapsed"); }); });
        if (collapseBtn) collapseBtn.addEventListener("click", function () { groups.forEach(function (tb) { if (tb.classList.contains("ug-group-collapsible")) tb.classList.add("ug-collapsed"); }); });
      })();
    `;
    return "<!DOCTYPE html>\n<html lang=\"ru\">\n<head>\n<meta charset=\"utf-8\">\n"
      + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
      + "<title>" + escHtml(title) + "</title>\n<style>" + css + "</style>\n</head>\n<body>\n"
      + '<div class="ug-page">'
      + "<header class=\"ug-head\"><div>"
      + "<h1>" + escHtml(title) + "</h1>"
      + '<div class="ug-meta">Устройство: <b>' + escHtml(host) + "</b> · Снимок: <b>" + escHtml(when) + "</b> · Правил: <b>" + rules.length + "</b> · Секций: <b>" + sectionsTotal + "</b> · Включено: <b>" + enabledCount + "</b>"
      + ((meta && meta.profileName) ? " · Профиль секций: <b>" + escHtml(meta.profileName) + "</b>" : "") + "</div>"
      + "</div>"
      + '<div class="ug-note">Секции — визуальная группировка из браузера; правила на устройстве не изменялись. Содержимое сетевых объектов (IP-адреса) загружено из UserGate на момент снимка. Файл автономный: открывается без UserGate и без интернета.</div>'
      + "</header>"
      + '<div class="ug-toolbar"><input id="ug-q" type="search" placeholder="Поиск по названию, IP-адресу, объекту, сервису, описанию…" autocomplete="off">'
      + '<button type="button" id="ug-expand">Развернуть все</button>'
      + '<button type="button" id="ug-collapse">Свернуть все</button>'
      + '<span id="ug-found" class="ug-found"></span></div>'
      + '<div class="ug-table-wrap"><table class="ug-table"><thead><tr>'
      + '<th class="c-pos">#</th><th class="c-name">Название</th><th class="c-action">Действие</th>'
      + '<th class="c-src">Источник</th><th class="c-dst">Назначение</th><th class="c-users">Пользователи</th>'
      + '<th class="c-svc">Сервис</th><th class="c-prof">Профили / условия</th><th class="c-log">Журнал</th><th class="c-tags">Теги</th>'
      + "</tr></thead>"
      + (body || '<tbody><tr><td colspan="10" class="ug-empty">Правила не найдены</td></tr></tbody>')
      + "</table></div>"
      + '<footer class="ug-foot">Сформировано расширением «UserGate NGFW — Секции правил» ' + escHtml((meta && meta.version) || "1.3.1") + " · " + escHtml(when) + "</footer>"
      + "</div>\n<script>" + js + "</script>\n</body>\n</html>\n";
  }
  function fetchAllRulesForExport() {
    return new Promise((resolve, reject) => {
      const EA = window.Entensys && window.Entensys.Ajax;
      if (!EA || typeof EA.request !== "function") {
        reject(new Error("API консоли UserGate недоступно"));
        return;
      }
      const all = [];
      const limit = 100;
      let page = 1;
      let guard = 0;
      const next = () => {
        if (++guard > 500) { reject(new Error("Слишком много страниц правил")); return; }
        try {
          EA.request({
            controller: "fwrules",
            action: "FirewallRulesListForGrid",
            method: "POST",
            params: { page: page, start: (page - 1) * limit, limit: limit },
            success: function (resp) {
              const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
              const total = (resp && typeof resp.total === "number") ? resp.total : items.length;
              for (const it of items) all.push(it);
              if (items.length && all.length < total) { page++; next(); }
              else resolve({ items: all, total: total });
            },
            failure: function (err) {
              const msg = (err && (err.error || err.errorCode)) ? String(err.error || err.errorCode) : "ошибка запроса";
              reject(new Error(msg));
            }
          });
        } catch (e) { reject(e); }
      };
      next();
    });
  }
  async function exportRulesHtml(btn) {
    if (btn && btn.disabled) return;
    const oldText = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Загрузка правил…"; }
    try {
      const res = await fetchAllRulesForExport();
      const items = res.items || [];
      if (!items.length) { toast("Правила не найдены"); return; }
      const listIds = collectListIds(items);
      let objMap = {};
      if (listIds.length) {
        if (btn) btn.textContent = "Загрузка объектов…";
        objMap = await fetchNetworkObjects(listIds);
      }
      const prof = activeProfile();
      const html = buildRulesHtml(items, { generatedAt: new Date(), version: "1.3.1", profileName: prof ? prof.name : "" }, objMap);
      downloadFile(fileStamp("usergate-firewall-rules", "html"), html, "text/html;charset=utf-8");
      toast("HTML-файл сформирован: правил — " + items.length + (listIds.length ? ", объектов — " + listIds.length : ""));
    } catch (e) {
      console.warn("[UG Sections] HTML export failed", e);
      toast("Не удалось выгрузить правила: " + ((e && e.message) || "ошибка"));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldText || "Правила в HTML"; }
    }
  }

  // ------------------------------------------------------------------ анализ правил
  let analysisRaw = null;          // { rules, meta, objMap, at }
  let analysis = null;             // { generatedAt, items, flagMap, summary, countsByCode, rawRules }
  let analysisBusy = false;
  let analysisError = null;
  let analysisStatusText = "";
  let analysisOpen = false;
  let analysisEl = null;
  let analysisSeverityFilter = "all";

  const ANALYSIS_SEV_RANK = { high: 3, warn: 2, info: 1 };
  const ANALYSIS_SEV_LABELS = { high: "Высокий", warn: "Предупреждение", info: "Инфо" };

  function arrOf(v) { return Array.isArray(v) ? v : []; }
  function ruleIsDefault(r) { return !r || r.id === -1 || !r.position_layer; }
  function ruleRecordKey(r) { return (r && r.guid) ? String(r.guid) : ("id:" + (r ? r.id : "")); }
  function recordKeyFromRecord(rec) {
    try {
      const guid = rec.get("guid");
      return guid ? String(guid) : ("id:" + rec.get("id"));
    } catch (e) { return ""; }
  }
  function actionLabelOf(r) { return RULE_ACTION_LABELS[String(r.action || "")] || String(r.action || "—"); }
  function ruleRefShort(r) { return "№" + (r.position != null ? r.position : "?") + " «" + (r.name || "Без названия") + "»"; }
  function addRuleFlag(flags, code, severity, title, detail) {
    for (const f of flags) if (f.code === code && f.detail === (detail || "")) return;
    flags.push({ code: code, severity: severity, title: title, detail: detail || "" });
  }
  function stableValue(v) {
    if (Array.isArray(v)) return v.map(stableValue);
    if (v && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).sort()) o[k] = stableValue(v[k]);
      return o;
    }
    return v;
  }
  function sortedTuples(v) {
    return arrOf(v).map((t) => JSON.stringify(stableValue(t))).sort();
  }
  function ruleCriteriaKey(r) {
    return JSON.stringify({
      layer: r.position_layer || "",
      sz: sortedTuples(r.src_zones),
      dz: sortedTuples(r.dst_zones),
      si: sortedTuples(r.src_ips),
      di: sortedTuples(r.dst_ips),
      u: sortedTuples(r.users),
      sv: sortedTuples(r.services),
      neg: [!!r.src_zones_negate, !!r.dst_zones_negate, !!r.src_ips_negate, !!r.dst_ips_negate, !!r.services_negate],
      l7: stableValue(r.l7_profile || false),
      ips: stableValue(r.ips_profile || false),
      hip: sortedTuples(r.hip_profiles),
      tr: sortedTuples(r.time_restrictions),
      sc: stableValue(r.scenario_rule_id || false)
    });
  }

  function ipv4ToInt(ip) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip == null ? "" : ip).trim());
    if (!m) return null;
    const p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    for (const n of p) if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    return ((p[0] * 16777216) + (p[1] * 65536) + (p[2] * 256) + p[3]) >>> 0;
  }
  function parseAddressValue(v) {
    const s = String(v == null ? "" : v).trim();
    if (!s) return null;
    if (s.indexOf("/") !== -1) {
      const parts = s.split("/");
      if (parts.length !== 2) return null;
      const ip = ipv4ToInt(parts[0]);
      const pref = Number(parts[1]);
      if (ip == null || !Number.isInteger(pref) || pref < 0 || pref > 32) return null;
      const mask = pref === 0 ? 0 : ((0xFFFFFFFF << (32 - pref)) >>> 0);
      const start = (ip & mask) >>> 0;
      const end = (start | ((~mask) >>> 0)) >>> 0;
      return [start, end];
    }
    if (s.indexOf("-") !== -1) {
      const parts = s.split("-");
      if (parts.length !== 2) return null;
      const a = ipv4ToInt(parts[0].trim());
      const b = ipv4ToInt(parts[1].trim());
      if (a == null || b == null || b < a) return null;
      return [a, b];
    }
    const n = ipv4ToInt(s);
    return n == null ? null : [n, n];
  }
  function mergeRanges(ranges) {
    const list = ranges.map((r) => [r[0], r[1]]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const r of list) {
      if (!out.length || r[0] > out[out.length - 1][1] + 1) out.push(r);
      else if (r[1] > out[out.length - 1][1]) out[out.length - 1][1] = r[1];
    }
    return out;
  }
  function rangesCover(aRanges, bRanges) {
    for (const b of bRanges) {
      let covered = false;
      for (const a of aRanges) {
        if (a[0] <= b[0] && b[1] <= a[1]) { covered = true; break; }
        if (a[0] > b[0]) break;
      }
      if (!covered) return false;
    }
    return true;
  }
  function zoneKey(z) {
    if (Array.isArray(z)) return "z:" + String(z[0] != null ? z[0] : z[1]);
    if (z && typeof z === "object") return "z:" + String(z.id != null ? z.id : (z.name || ""));
    return "z:" + String(z);
  }
  function serviceKey(s) {
    if (Array.isArray(s)) return "s:" + String(s[0]) + ":" + String(s[1] != null ? s[1] : s[2]);
    if (s && typeof s === "object") return "s:" + String(s.id != null ? s.id : (s.name || ""));
    return "s:" + String(s);
  }
  function setFromValues(values, keyFn) {
    const set = new Set();
    for (const v of arrOf(values)) set.add(keyFn(v));
    return set;
  }
  function buildAddressSet(arrVals, objMap, meta) {
    const list = arrOf(arrVals);
    if (!list.length) return { any: true, ranges: [] };
    const ranges = [];
    for (const t of list) {
      if (!Array.isArray(t)) {
        const p = parseAddressValue(t);
        if (!p) return null;
        ranges.push(p);
        continue;
      }
      const type = t[0];
      if (type === "ip") {
        const p = parseAddressValue(t[1] != null ? t[1] : t[2]);
        if (!p) return null;
        ranges.push(p);
      } else if (type === "list_id") {
        const id = String(t[1]);
        const m = meta ? meta[id] : null;
        if (m && m.hidden_data) return null;
        const oc = objMap ? objMap[id] : null;
        if (!oc || oc.unavailable) return null;
        for (const val of arrOf(oc.items)) {
          const p = parseAddressValue(val);
          if (!p) return null;
          ranges.push(p);
        }
      } else {
        return null;
      }
    }
    return { any: false, ranges: mergeRanges(ranges) };
  }
  function buildRuleMatchModel(r, objMap, meta) {
    if (r.src_zones_negate || r.dst_zones_negate || r.src_ips_negate || r.dst_ips_negate || r.services_negate) return null;
    if (arrOf(r.users).length) return null;
    if (profileName(r.l7_profile) || profileName(r.ips_profile)) return null;
    if (arrOf(r.hip_profiles).length || arrOf(r.time_restrictions).length) return null;
    if (profileName(r.scenario_rule_id)) return null;
    if (r.limit === true) return null;
    const srcIps = buildAddressSet(r.src_ips, objMap, meta);
    const dstIps = buildAddressSet(r.dst_ips, objMap, meta);
    if (!srcIps || !dstIps) return null;
    if (!srcIps.any && !srcIps.ranges.length) return null;
    if (!dstIps.any && !dstIps.ranges.length) return null;
    const sz = arrOf(r.src_zones);
    const dz = arrOf(r.dst_zones);
    const sv = arrOf(r.services);
    return {
      srcZones: { any: sz.length === 0, set: setFromValues(sz, zoneKey) },
      dstZones: { any: dz.length === 0, set: setFromValues(dz, zoneKey) },
      srcIps: srcIps,
      dstIps: dstIps,
      services: { any: sv.length === 0, set: setFromValues(sv, serviceKey) }
    };
  }
  function zonesCover(a, b) {
    if (a.any) return true;
    if (b.any) return false;
    for (const k of b.set) if (!a.set.has(k)) return false;
    return true;
  }
  function servicesCover(a, b) {
    if (a.any) return true;
    if (b.any) return false;
    for (const k of b.set) if (!a.set.has(k)) return false;
    return true;
  }
  function ipsCover(a, b) {
    if (a.any) return true;
    if (b.any) return false;
    return rangesCover(a.ranges, b.ranges);
  }
  function modelCovers(a, b) {
    return zonesCover(a.srcZones, b.srcZones) && zonesCover(a.dstZones, b.dstZones) &&
      ipsCover(a.srcIps, b.srcIps) && ipsCover(a.dstIps, b.dstIps) &&
      servicesCover(a.services, b.services);
  }

  function computeRuleAnalysis(raw) {
    const rulesAll = arrOf(raw && raw.rules);
    const meta = (raw && raw.meta) || null;
    const objMap = (raw && raw.objMap) || {};
    const rules = rulesAll.filter((r) => r && !ruleIsDefault(r));
    const results = rules.map((r, idx) => ({ rule: r, idx: idx, flags: [] }));

    // Дубли и точные конфликты по одинаковым условиям
    const groups = new Map();
    for (const item of results) {
      const key = ruleCriteriaKey(item.rule);
      let g = groups.get(key);
      if (!g) { g = []; groups.set(key, g); }
      g.push(item);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      for (let i = 0; i < g.length; i++) {
        const cur = g[i];
        if (cur.rule.enabled === false) continue;
        const prevSame = g.slice(0, i).filter((x) => x.rule.enabled !== false && String(x.rule.action || "") === String(cur.rule.action || ""));
        if (prevSame.length) {
          addRuleFlag(cur.flags, "duplicate", "warn", "Дубликат правила",
            "Условия и действие совпадают с правилом " + ruleRefShort(prevSame[0].rule));
        }
        const prevDiff = g.slice(0, i).find((x) => x.rule.enabled !== false && String(x.rule.action || "") !== String(cur.rule.action || ""));
        if (prevDiff) {
          addRuleFlag(cur.flags, "conflict_exact", "high", "Конфликт: одинаковые условия, разные действия",
            "Условия совпадают с правилом " + ruleRefShort(prevDiff.rule) + " (" + actionLabelOf(prevDiff.rule) + "), здесь действие: " + actionLabelOf(cur.rule));
        }
      }
    }

    // Потенциальное затенение / перекрытие внутри слоя (консервативно, только простые правила)
    const byLayer = new Map();
    for (const item of results) {
      const layer = item.rule.position_layer || "";
      if (!byLayer.has(layer)) byLayer.set(layer, []);
      byLayer.get(layer).push(item);
    }
    for (const [, layerItems] of byLayer) {
      const modelCache = new Map();
      const getModel = (item) => {
        if (modelCache.has(item)) return modelCache.get(item);
        const m = buildRuleMatchModel(item.rule, objMap, meta);
        modelCache.set(item, m);
        return m;
      };
      for (let i = 0; i < layerItems.length; i++) {
        const b = layerItems[i];
        const rb = b.rule;
        if (rb.enabled === false || rb.active === false) continue;
        const mb = getModel(b);
        if (!mb) continue;
        for (let j = 0; j < i; j++) {
          const a = layerItems[j];
          const ra = a.rule;
          if (ra.enabled === false || ra.active === false) continue;
          const ma = getModel(a);
          if (!ma) continue;
          if (modelCovers(ma, mb)) {
            const same = String(ra.action || "") === String(rb.action || "");
            const hasExact = b.flags.some((f) => f.code === "conflict_exact" || f.code === "duplicate");
            if (!hasExact) {
              if (same) {
                addRuleFlag(b.flags, "shadowed", "warn", "Перекрывается более ранним правилом",
                  "Полностью покрывается правилом " + ruleRefShort(ra) + " с тем же действием (" + actionLabelOf(ra) + ") — правило избыточно");
              } else {
                addRuleFlag(b.flags, "shadowed_conflict", "high", "Перекрывается правилом с другим действием",
                  "Полностью покрывается правилом " + ruleRefShort(ra) + " (" + actionLabelOf(ra) + "), здесь действие: " + actionLabelOf(rb) + " — правило не сработает");
              }
            }
            break;
          }
        }
      }
    }

    // Широкие разрешения, отсутствие журналирования, объекты
    for (const item of results) {
      const r = item.rule;
      const enabled = r.enabled !== false;
      const active = r.active !== false;
      if (enabled && active && r.action === "accept" && !r.log) {
        addRuleFlag(item.flags, "no_log", "warn", "Разрешающее правило без журналирования",
          "Правило включено и разрешает трафик, но журналирование отключено");
      }
      const noNeg = !r.src_zones_negate && !r.dst_zones_negate && !r.src_ips_negate && !r.dst_ips_negate && !r.services_negate;
      if (enabled && active && r.action === "accept" && noNeg &&
          !arrOf(r.src_zones).length && !arrOf(r.dst_zones).length &&
          !arrOf(r.src_ips).length && !arrOf(r.dst_ips).length &&
          !arrOf(r.users).length && !arrOf(r.services).length) {
        addRuleFlag(item.flags, "broad_allow", "high", "Широкое разрешение «любой → любой»",
          "Разрешён весь трафик без ограничений по зонам, адресам, пользователям и сервисам");
      }
      const seenObj = new Set();
      const checkAddrField = (fieldName, fieldLabel) => {
        for (const t of arrOf(r[fieldName])) {
          if (!Array.isArray(t) || t[0] !== "list_id" || t[1] == null) continue;
          const id = String(t[1]);
          if (seenObj.has(id)) continue;
          seenObj.add(id);
          const name = (t[2] != null && t[2] !== false) ? String(t[2]) : ("Список #" + id);
          const m = meta ? meta[id] : null;
          if (meta && !m) {
            addRuleFlag(item.flags, "missing_object", "warn", "Объект не найден",
              "В " + fieldLabel + " указан список «" + name + "» (#" + id + "), которого нет среди списков адресов");
            continue;
          }
          if (m && m.hidden_data) continue;
          const oc = objMap ? objMap[id] : null;
          if (oc && oc.unavailable) {
            addRuleFlag(item.flags, "object_unreadable", "info", "Не удалось прочитать объект",
              "Список «" + name + "» (#" + id + ") недоступен для чтения" + (oc.error ? ": " + oc.error : ""));
            continue;
          }
          if (oc && (!oc.items || !oc.items.length)) {
            addRuleFlag(item.flags, "empty_object", "warn", "Пустой список адресов",
              "Объект «" + name + "» (#" + id + ") в " + fieldLabel + " не содержит адресов");
          }
        }
      };
      checkAddrField("src_ips", "адресе источника");
      checkAddrField("dst_ips", "адресе назначения");
    }

    // Отключённые правила между активными в пределах слоя
    for (const [, layerItems] of byLayer) {
      let firstEnabled = -1;
      let lastEnabled = -1;
      for (let i = 0; i < layerItems.length; i++) {
        if (layerItems[i].rule.enabled !== false) {
          if (firstEnabled < 0) firstEnabled = i;
          lastEnabled = i;
        }
      }
      if (firstEnabled >= 0 && lastEnabled - firstEnabled >= 2) {
        for (let i = firstEnabled + 1; i < lastEnabled; i++) {
          if (layerItems[i].rule.enabled === false) {
            addRuleFlag(layerItems[i].flags, "disabled_in_policy", "info", "Отключённое правило внутри политики",
              "Правило выключено и находится между активными правилами слоя");
          }
        }
      }
    }

    const flagMap = {};
    const items = [];
    const countsByCode = {};
    for (const it of results) {
      if (!it.flags.length) continue;
      it.flags.sort((a, b) => (ANALYSIS_SEV_RANK[b.severity] || 0) - (ANALYSIS_SEV_RANK[a.severity] || 0));
      const key = ruleRecordKey(it.rule);
      flagMap[key] = it.flags;
      const guid = it.rule.guid ? String(it.rule.guid) : "";
      items.push({
        key: key,
        guid: guid,
        id: it.rule.id,
        position: it.rule.position,
        name: it.rule.name || "",
        layer: it.rule.position_layer || "",
        action: it.rule.action || "",
        enabled: it.rule.enabled !== false,
        flags: it.flags
      });
      for (const f of it.flags) countsByCode[f.code] = (countsByCode[f.code] || 0) + 1;
    }
    items.sort((a, b) => {
      const sa = Math.max.apply(null, a.flags.map((f) => ANALYSIS_SEV_RANK[f.severity] || 0));
      const sb = Math.max.apply(null, b.flags.map((f) => ANALYSIS_SEV_RANK[f.severity] || 0));
      if (sb !== sa) return sb - sa;
      return (a.position != null ? a.position : 0) - (b.position != null ? b.position : 0);
    });

    let enabledCount = 0, disabledCount = 0, acceptCount = 0, dropCount = 0;
    let noLogCount = 0, broadCount = 0, duplicateRules = 0, conflictRules = 0, shadowRules = 0, objectRules = 0, disabledInPolicyCount = 0;
    for (const r of rules) {
      if (r.enabled !== false) enabledCount++; else disabledCount++;
      if (String(r.action || "") === "accept") acceptCount++;
      else if (String(r.action || "") === "drop") dropCount++;
    }
    for (const it of results) {
      if (!it.flags.length) continue;
      const has = (code) => it.flags.some((f) => f.code === code);
      if (has("no_log")) noLogCount++;
      if (has("broad_allow")) broadCount++;
      if (has("duplicate")) duplicateRules++;
      if (has("conflict_exact") || has("shadowed_conflict")) conflictRules++;
      if (has("shadowed")) shadowRules++;
      if (has("empty_object") || has("missing_object") || has("object_unreadable")) objectRules++;
      if (has("disabled_in_policy")) disabledInPolicyCount++;
    }
    const summary = {
      total: rules.length,
      enabled: enabledCount,
      disabled: disabledCount,
      accept: acceptCount,
      drop: dropCount,
      noLog: noLogCount,
      broadAllow: broadCount,
      duplicates: duplicateRules,
      conflicts: conflictRules,
      shadowed: shadowRules,
      objectIssues: objectRules,
      disabledInPolicy: disabledInPolicyCount,
      flaggedRules: items.length
    };
    return {
      generatedAt: (raw && raw.at) || new Date(),
      rawRules: rules,
      items: items,
      flagMap: flagMap,
      summary: summary,
      countsByCode: countsByCode
    };
  }

  async function fetchNetworksMeta() {
    const out = {};
    const limit = 100;
    let page = 1;
    let total = null;
    let got = 0;
    for (let guard = 0; guard < 100; guard++) {
      const resp = await eaRequest({
        controller: "networks",
        action: "NetworksList",
        method: "POST",
        params: { page: page, start: (page - 1) * limit, limit: limit }
      });
      const items = Array.isArray(resp.items) ? resp.items : [];
      if (typeof resp.total === "number") total = resp.total;
      for (const it of items) if (it && it.id != null) out[String(it.id)] = it;
      got += items.length;
      if (!items.length || (total != null && got >= total)) break;
      page++;
    }
    return out;
  }

  function setAnalysisStatusText(text) {
    analysisStatusText = text || "";
    if (analysisEl && analysisOpen) {
      const el = analysisEl.querySelector("[data-ug-an-status]");
      if (el) el.textContent = analysisStatusText;
    }
  }

  async function runRuleAnalysis() {
    if (analysisBusy) return;
    analysisBusy = true;
    analysisError = null;
    if (analysisOpen) renderAnalysis();
    try {
      setAnalysisStatusText("Загрузка правил…");
      const rulesRes = await fetchAllRulesForExport();
      const rules = (rulesRes && rulesRes.items) || [];
      const listIds = collectListIds(rules);
      let meta = null;
      try { meta = await fetchNetworksMeta(); } catch (e) { meta = null; }
      const idsToFetch = meta ? listIds.filter((id) => meta[String(id)] && !meta[String(id)].hidden_data) : listIds;
      let objMap = {};
      if (idsToFetch.length) {
        setAnalysisStatusText("Загрузка содержимого объектов…");
        objMap = await fetchNetworkObjects(idsToFetch);
      }
      analysisRaw = { rules: rules, meta: meta, objMap: objMap, at: new Date() };
      analysis = computeRuleAnalysis(analysisRaw);
      analysisBusy = false;
      analysisStatusText = "";
      refreshGrid();
      updateAnalysisButtonBadge();
      if (analysisOpen) renderAnalysis();
    } catch (e) {
      analysisBusy = false;
      analysisStatusText = "";
      analysisError = (e && e.message) ? e.message : "ошибка";
      console.warn("[UG Sections] rule analysis failed", e);
      if (analysisOpen) renderAnalysis();
    }
  }

  function buildAnalysisSections() {
    const out = [];
    const map = new Map();
    if (analysis && analysis.rawRules) {
      for (const sec of state.sections) {
        const row = { id: sec.id, name: sec.name, color: sec.color, total: 0, flagged: 0 };
        out.push(row);
        map.set(sec.id, row);
      }
      const flaggedKeys = new Set(analysis.items.map((it) => it.key));
      var outside = { total: 0, flagged: 0 };
      for (const r of analysis.rawRules) {
        const key = ruleRecordKey(r);
        const guid = r.guid ? String(r.guid) : "";
        const sid = guid ? (state.assignments[guid] || "") : "";
        const sec = sid ? map.get(sid) : null;
        const isFlagged = flaggedKeys.has(key);
        if (sec) {
          sec.total++;
          if (isFlagged) sec.flagged++;
        } else {
          outside.total++;
          if (isFlagged) outside.flagged++;
        }
      }
      return { sections: out, outside: outside };
    }
    return { sections: out, outside: { total: 0, flagged: 0 } };
  }

  function updateAnalysisButtonBadge() {
    if (!panelEl) return;
    const btn = panelEl.querySelector('[data-ug-panel="analysis"]');
    if (!btn) return;
    const n = analysis && analysis.summary ? analysis.summary.flaggedRules : 0;
    btn.textContent = "Анализ правил" + (n > 0 ? " (" + n + ")" : "");
  }

  function filterFlagsForView(flags) {
    if (analysisSeverityFilter === "all") return flags;
    return flags.filter((f) => f.severity === analysisSeverityFilter);
  }

  function ensureAnalysisWindow() {
    if (analysisEl && document.body.contains(analysisEl)) return analysisEl;
    const w = document.createElement("div");
    w.id = "ug-analysis";
    w.hidden = true;
    w.innerHTML = ""
      + '<div class="ug-an-hd">'
      +   '<span class="ug-an-title">Анализ правил межсетевого экрана</span>'
      +   '<span class="ug-an-hd-btns">'
      +     '<button type="button" class="ug-icon-btn" data-ug-analysis="refresh" title="Пересчитать анализ">⟳</button>'
      +     '<button type="button" class="ug-icon-btn" data-ug-analysis="close" title="Закрыть">✕</button>'
      +   "</span>"
      + "</div>"
      + '<div class="ug-an-body">'
      +   '<div class="ug-an-status" data-ug-an-status></div>'
      +   '<div class="ug-an-stats" data-ug-an-stats></div>'
      +   '<div class="ug-an-filters" data-ug-an-filters>'
      +     '<button type="button" class="ug-btn ug-an-filter" data-ug-an-filter="all">Все</button>'
      +     '<button type="button" class="ug-btn ug-an-filter" data-ug-an-filter="high">Высокий</button>'
      +     '<button type="button" class="ug-btn ug-an-filter" data-ug-an-filter="warn">Предупреждения</button>'
      +     '<button type="button" class="ug-btn ug-an-filter" data-ug-an-filter="info">Инфо</button>'
      +   "</div>"
      +   '<div class="ug-an-sections" data-ug-an-sections></div>'
      +   '<div class="ug-an-list" data-ug-an-list></div>'
      +   '<div class="ug-an-foot">Проверки консервативные: затенение и конфликты оцениваются для простых правил (без пользователей, L7/IPS/HIP-профилей, расписаний, сценариев, negate и лимитов) по зонам, IP-сетям и сервисам. Результат — подсказка для анализа, а не замена полному аудиту.</div>'
      + "</div>";
    document.body.appendChild(w);
    w.addEventListener("click", onAnalysisClick);
    initAnalysisDrag(w);
    analysisEl = w;
    return w;
  }

  function onAnalysisClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const actBtn = t.closest("[data-ug-analysis]");
    if (actBtn) {
      const act = actBtn.getAttribute("data-ug-analysis");
      if (act === "close") closeAnalysisWindow();
      else if (act === "refresh") runRuleAnalysis();
      else if (act === "show") focusRuleByKey(actBtn.getAttribute("data-ug-rule-key"));
      return;
    }
    const fbtn = t.closest("[data-ug-an-filter]");
    if (fbtn) {
      analysisSeverityFilter = fbtn.getAttribute("data-ug-an-filter") || "all";
      renderAnalysis();
    }
  }

  function initAnalysisDrag(w) {
    const hd = w.querySelector(".ug-an-hd");
    if (!hd) return;
    let drag = null;
    hd.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest("[data-ug-analysis]")) return;
      const r = w.getBoundingClientRect();
      w.style.left = r.left + "px";
      w.style.top = r.top + "px";
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      const x = Math.min(Math.max(0, e.clientX - drag.dx), Math.max(0, window.innerWidth - 80));
      const y = Math.min(Math.max(0, e.clientY - drag.dy), Math.max(0, window.innerHeight - 40));
      w.style.left = x + "px";
      w.style.top = y + "px";
    });
    window.addEventListener("mouseup", () => { drag = null; });
  }

  function openAnalysisWindow() {
    analysisOpen = true;
    const w = ensureAnalysisWindow();
    w.hidden = false;
    renderAnalysis();
    if (!analysis && !analysisBusy && !analysisError) runRuleAnalysis();
  }
  function closeAnalysisWindow() {
    analysisOpen = false;
    if (analysisEl) analysisEl.hidden = true;
  }

  function renderAnalysis() {
    if (!analysisOpen) return;
    const w = ensureAnalysisWindow();
    const statusEl = w.querySelector("[data-ug-an-status]");
    const statsEl = w.querySelector("[data-ug-an-stats]");
    const filtersEl = w.querySelector("[data-ug-an-filters]");
    const sectionsEl = w.querySelector("[data-ug-an-sections]");
    const listEl = w.querySelector("[data-ug-an-list]");
    const refreshBtn = w.querySelector('[data-ug-analysis="refresh"]');
    if (refreshBtn) refreshBtn.disabled = !!analysisBusy;

    if (analysisBusy) {
      statusEl.textContent = analysisStatusText || "Анализ выполняется…";
      if (!analysis) {
        statsEl.innerHTML = "";
        filtersEl.innerHTML = "";
        sectionsEl.innerHTML = "";
        listEl.innerHTML = '<div class="ug-an-empty">Идёт загрузка правил и объектов…</div>';
        return;
      }
    } else if (analysisError) {
      statusEl.textContent = "Ошибка анализа: " + analysisError;
      if (!analysis) {
        statsEl.innerHTML = "";
        filtersEl.innerHTML = "";
        sectionsEl.innerHTML = "";
        listEl.innerHTML = '<div class="ug-an-empty">Не удалось выполнить анализ. Нажмите ⟳ для повтора.</div>';
        return;
      }
    } else if (!analysis) {
      statusEl.textContent = "Анализ ещё не выполнялся. Нажмите ⟳, чтобы пересчитать.";
      statsEl.innerHTML = "";
      filtersEl.innerHTML = "";
      sectionsEl.innerHTML = "";
      listEl.innerHTML = "";
      return;
    } else {
      const objCount = analysisRaw && analysisRaw.objMap ? Object.keys(analysisRaw.objMap).length : 0;
      const dt = analysis.generatedAt instanceof Date ? analysis.generatedAt : new Date(analysis.generatedAt);
      const pad = (n) => String(n).padStart(2, "0");
      const when = dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate()) + " " + pad(dt.getHours()) + ":" + pad(dt.getMinutes());
      statusEl.textContent = "Правил: " + analysis.summary.total + " · объектов загружено: " + objCount + " · " + when;
    }

    const s = analysis.summary;
    const secData = buildAnalysisSections();
    const outside = secData.outside;
    const stats = [
      { label: "Правил", value: s.total, cls: "" },
      { label: "Включено / отключено", value: s.enabled + " / " + s.disabled, cls: "" },
      { label: "Разрешить / запретить", value: s.accept + " / " + s.drop, cls: "" },
      { label: "Без журналирования", value: s.noLog, cls: s.noLog ? "warn" : "" },
      { label: "Широких «любой→любой»", value: s.broadAllow, cls: s.broadAllow ? "high" : "" },
      { label: "Конфликтов", value: s.conflicts, cls: s.conflicts ? "high" : "" },
      { label: "Дублей / перекрытий", value: (s.duplicates + s.shadowed), cls: (s.duplicates + s.shadowed) ? "warn" : "" },
      { label: "Проблем с объектами", value: s.objectIssues, cls: s.objectIssues ? "warn" : "" },
      { label: "Правил с замечаниями", value: s.flaggedRules, cls: s.flaggedRules ? "warn" : "" },
      { label: "Вне секций", value: outside.total, cls: "" }
    ];
    statsEl.innerHTML = stats.map((st) => '<div class="ug-an-stat' + (st.cls ? " ug-an-stat-" + st.cls : "") + '"><b>' + escHtml(String(st.value)) + "</b><span>" + escHtml(st.label) + "</span></div>").join("");

    const sevCounts = { all: analysis.items.length, high: 0, warn: 0, info: 0 };
    for (const it of analysis.items) {
      const seen = {};
      for (const f of it.flags) { if (!seen[f.severity]) { seen[f.severity] = true; if (sevCounts[f.severity] != null) sevCounts[f.severity]++; } }
    }
    const filterLabels = { all: "Все", high: "Высокий", warn: "Предупреждения", info: "Инфо" };
    filtersEl.innerHTML = Object.keys(filterLabels).map((k) =>
      '<button type="button" class="ug-btn ug-an-filter' + (analysisSeverityFilter === k ? " ug-an-filter-active" : "") + '" data-ug-an-filter="' + k + '"' + (sevCounts[k] ? "" : " disabled") + '>' + filterLabels[k] + " (" + sevCounts[k] + ")</button>"
    ).join("");

    let sectionsHtml = '<div class="ug-an-sec-title">По секциям:</div><div class="ug-an-sec-chips">';
    for (const sec of secData.sections) {
      sectionsHtml += '<span class="ug-an-sec-chip" style="--ug-color:' + escAttr(sec.color || "#2f80ed") + '"><span class="ug-an-sec-dot"></span>' + escHtml(sec.name) + ' <b>' + sec.total + '</b>' + (sec.flagged ? ' <span class="ug-an-sec-warn">⚑ ' + sec.flagged + '</span>' : '') + '</span>';
    }
    if (outside.total) {
      sectionsHtml += '<span class="ug-an-sec-chip ug-an-sec-outside">Вне секций <b>' + outside.total + '</b>' + (outside.flagged ? ' <span class="ug-an-sec-warn">⚑ ' + outside.flagged + '</span>' : '') + '</span>';
    }
    sectionsHtml += "</div>";
    sectionsEl.innerHTML = sectionsHtml;

    const cards = [];
    for (const it of analysis.items) {
      const flags = filterFlagsForView(it.flags);
      if (!flags.length) continue;
      const sec = it.guid ? getSection(state.assignments[it.guid] || "") : null;
      const topRank = Math.max.apply(null, flags.map((f) => ANALYSIS_SEV_RANK[f.severity] || 0));
      const topSev = topRank >= 3 ? "high" : (topRank >= 2 ? "warn" : "info");
      const metaBits = [sec ? "Секция: " + sec.name : "Вне секций", it.enabled ? "включено" : "отключено", "действие: " + actionLabelOf({ action: it.action })];
      cards.push(
        '<div class="ug-an-rule ug-an-rule-' + topSev + '">'
        + '<div class="ug-an-rule-head">'
        +   '<span class="ug-an-pos">#' + escHtml(it.position != null ? String(it.position) : "?") + "</span>"
        +   '<span class="ug-an-name">' + escHtml(it.name || "Без названия") + "</span>"
        +   '<span class="ug-an-meta">' + escHtml(metaBits.join(" · ")) + "</span>"
        +   '<button type="button" class="ug-btn ug-an-show" data-ug-analysis="show" data-ug-rule-key="' + escAttr(it.key) + '">Показать</button>'
        + "</div>"
        + '<ul class="ug-an-flags">'
        + flags.map((f) => '<li class="ug-an-flag ug-an-flag-' + f.severity + '"><span class="ug-an-sev-badge">' + escHtml(ANALYSIS_SEV_LABELS[f.severity] || f.severity) + "</span><b>" + escHtml(f.title) + "</b>" + (f.detail ? " — " + escHtml(f.detail) : "") + "</li>").join("")
        + "</ul>"
        + "</div>"
      );
    }
    if (cards.length) {
      listEl.innerHTML = '<div class="ug-an-list-title">Правила с замечаниями (' + cards.length + "):</div>" + cards.join("");
    } else {
      listEl.innerHTML = '<div class="ug-an-empty">' + (analysis.items.length ? "Нет правил с замечаниями выбранной важности." : "Замечаний не найдено.") + "</div>";
    }
  }

  function findLoadedRecordByKey(key) {
    if (!ctx || !ctx.grid || ctx.grid.isDestroyed) return null;
    try {
      const st = ctx.store;
      const total = st.getCount ? st.getCount() : 0;
      for (let i = 0; i < total; i++) {
        const r = st.getAt(i);
        if (r && recordKeyFromRecord(r) === String(key)) return r;
      }
    } catch (e) { /* ignore */ }
    return null;
  }
  function prefetchStorePage(store, page) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      try {
        if (!store || typeof store.prefetchPage !== "function") { finish(); return; }
        store.prefetchPage(page, { callback: finish, scope: store });
      } catch (e) { finish(); return; }
      setTimeout(finish, 6000);
    });
  }
  async function focusRuleByKey(key) {
    if (!ctx || !ctx.grid || ctx.grid.isDestroyed) {
      toast("Откройте таблицу правил межсетевого экрана");
      return;
    }
    if (!key) return;
    const keyStr = String(key);
    let rec = findLoadedRecordByKey(keyStr);
    if (!rec) {
      let targetIndex = -1;
      try {
        if (analysis && Array.isArray(analysis.rawRules)) {
          targetIndex = analysis.rawRules.findIndex((r) => ruleRecordKey(r) === keyStr);
        }
      } catch (e) { targetIndex = -1; }
      const pageSize = (ctx.store && ctx.store.pageSize) || 100;
      if (targetIndex >= 0) {
        const page = Math.floor(targetIndex / pageSize) + 1;
        let cached = false;
        try { cached = !!(ctx.store.pageCached && ctx.store.pageCached(page)); } catch (e) { cached = false; }
        if (!cached) await prefetchStorePage(ctx.store, page);
        rec = findLoadedRecordByKey(keyStr);
      }
      if (!rec) {
        const total = (ctx.store && typeof ctx.store.getTotalCount === "function")
          ? ctx.store.getTotalCount() : (ctx.store && ctx.store.getCount ? ctx.store.getCount() : 0);
        const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
        for (let p = 1; p <= Math.min(pages, 200) && !rec; p++) {
          let cached = false;
          try { cached = !!(ctx.store.pageCached && ctx.store.pageCached(p)); } catch (e) { cached = false; }
          if (!cached) await prefetchStorePage(ctx.store, p);
          rec = findLoadedRecordByKey(keyStr);
        }
      }
    }
    if (!rec) {
      toast("Правило не найдено в таблице — обновите страницу");
      return;
    }
    try {
      const guid = rec.get("guid");
      const sid = guid ? (state.assignments[String(guid)] || "") : "";
      const sec = sid ? getSection(sid) : null;
      if (sec && sec.collapsed) {
        sec.collapsed = false;
        saveState();
        refreshGrid();
      }
    } catch (e) { /* ignore */ }
    try {
      const br = ctx.view.bufferedRenderer;
      if (br && typeof br.scrollTo === "function") br.scrollTo(rec, false);
      else if (ctx.view && typeof ctx.view.scrollTo === "function") ctx.view.scrollTo(rec, false);
    } catch (e) { /* ignore */ }
    try { ctx.grid.getSelectionModel().select(rec); } catch (e) { try { ctx.grid.getSelectionModel().select([rec]); } catch (e2) { /* ignore */ } }
  }

  // ------------------------------------------------------------------ панель управления
  function ensurePanel() {
    if (panelEl && document.body.contains(panelEl)) return panelEl;
    const p = document.createElement("div");
    p.id = "ug-sec-panel";
    p.hidden = true;
    p.innerHTML = ""
      + '<div class="ug-panel-hd">'
      +   '<span class="ug-panel-title">Секции правил межсетевого экрана</span>'
      +   '<button type="button" class="ug-icon-btn" data-ug-panel="close" title="Закрыть">✕</button>'
      + "</div>"
      + '<div class="ug-panel-body">'
      +   '<div class="ug-profile-box">'
      +     '<div class="ug-profile-line">'
      +       '<label class="ug-profile-lbl" for="ug-profile-select">Профиль МЭ:</label>'
      +       '<select id="ug-profile-select" class="ug-profile-select" data-ug-profile-select title="Профиль секций для текущего межсетевого экрана"></select>'
      +       '<button type="button" class="ug-mini-btn" data-ug-panel="profile-new" title="Создать новый профиль">＋</button>'
      +       '<button type="button" class="ug-mini-btn" data-ug-panel="profile-rename" title="Переименовать профиль">✎</button>'
      +       '<button type="button" class="ug-mini-btn" data-ug-panel="profile-delete" title="Удалить профиль">✕</button>'
      +     "</div>"
      +     '<div class="ug-profile-info" data-ug-profile-info></div>'
      +   "</div>"
      +   '<div class="ug-notice">Секции — это визуальная группировка правил в браузере. Порядок и логика правил в UserGate не изменяются.</div>'
      +   '<div class="ug-sel-box">'
      +     '<div class="ug-sel-line"><span>Выбрано правил: <b data-ug-sel-count>0</b></span><span class="ug-sel-hint">клик, Ctrl+клик, Shift+клик</span></div>'
      +     '<div class="ug-sel-note" data-ug-sel-note style="display:none"></div>'
      +     '<div class="ug-sel-actions">'
      +       '<button type="button" class="ug-btn ug-btn-primary" data-ug-panel="new-from-selection" disabled>Создать секцию из выделенных</button>'
      +       '<button type="button" class="ug-btn" data-ug-panel="unassign-selection" disabled>Убрать из секции</button>'
      +     "</div>"
      +   "</div>"
      +   '<div class="ug-sections-list" data-ug-list></div>'
      +   '<div class="ug-panel-foot">'
      +     '<button type="button" class="ug-btn" data-ug-panel="new-section">＋ Новая секция</button>'
      +     '<button type="button" class="ug-btn ug-btn-danger" data-ug-panel="reset">Сбросить все</button>'
      +   "</div>"
      +   '<div class="ug-panel-tools">'
      +     '<button type="button" class="ug-btn" data-ug-panel="export-json" title="Сохранить секции и назначения в JSON-файл (для переноса в другой браузер)">Экспорт секций</button>'
      +     '<button type="button" class="ug-btn" data-ug-panel="import-json" title="Загрузить секции и назначения из JSON-файла">Импорт секций</button>'
      +     '<input type="file" class="ug-import-file" data-ug-import-file accept=".json,application/json" hidden>'
      +     '<button type="button" class="ug-btn" data-ug-panel="export-html" title="Сохранить все правила (с секциями) в автономный HTML-файл для просмотра вне UserGate">Правила в HTML</button>'
      +     '<button type="button" class="ug-btn" data-ug-panel="analysis" title="Проверить правила: дубли, перекрытия, широкие разрешения, журналирование, объекты">Анализ правил</button>'
      +   "</div>"
      + "</div>";
    document.body.appendChild(p);
    p.addEventListener("click", onPanelClick);
    p.addEventListener("change", onPanelChange);
    p.addEventListener("keydown", onPanelKeydown);
    initPanelDrag(p);
    panelEl = p;
    return p;
  }

  function renderPanel(focusSecId, focusName) {
    const p = ensurePanel();
    renderProfileBar();
    updateAnalysisButtonBadge();
    const list = p.querySelector("[data-ug-list]");
    if (!list) return;
    list.innerHTML = "";
    if (!state.sections.length) {
      const empty = document.createElement("div");
      empty.className = "ug-empty";
      empty.textContent = "Секций пока нет. Создайте секцию и назначьте в неё правила.";
      list.appendChild(empty);
    } else {
      for (const sec of state.sections) {
        const row = document.createElement("div");
        row.className = "ug-sec-item" + (sec.id === focusSecId ? " ug-sec-focus" : "");
        row.setAttribute("data-ug-sec-id", sec.id);
        row.innerHTML = ""
          + '<input type="color" class="ug-sec-color" data-ug-sec-field="color" value="' + escAttr(sec.color) + '" title="Цвет секции">'
          + '<input type="text" class="ug-sec-name" data-ug-sec-field="name" value="' + escAttr(sec.name) + '" maxlength="120" spellcheck="false" title="Название секции">'
          + '<span class="ug-sec-count" title="Правил в секции">' + countAssigned(sec.id) + "</span>"
          + '<span class="ug-sec-actions">'
          +   '<button type="button" class="ug-btn" data-ug-sec-action="assign" title="Назначить выделенные правила в эту секцию">Назначить</button>'
          +   '<button type="button" class="ug-btn" data-ug-sec-action="toggle" title="' + (sec.collapsed ? "Развернуть секцию" : "Свернуть секцию") + '">' + (sec.collapsed ? "▸" : "▾") + "</button>"
          +   '<button type="button" class="ug-btn ug-btn-danger" data-ug-sec-action="delete" title="Удалить секцию">✕</button>'
          + "</span>";
        list.appendChild(row);
      }
    }
    updateSelectionUi();
    if (focusSecId) {
      const row = list.querySelector('[data-ug-sec-id="' + cssEscape(focusSecId) + '"]');
      if (row) {
        try { row.scrollIntoView({ block: "nearest" }); } catch (e) { /* ignore */ }
        if (focusName) {
          const inp = row.querySelector(".ug-sec-name");
          // отложенно: Ext-меню после закрытия может вернуть фокус на body
          if (inp) setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }, 40);
        }
      }
    }
  }

  function profileOptionLabel(prof) {
    let label = prof.name;
    if (prof.sections && prof.sections.length) label += " · " + prof.sections.length + " секц.";
    const host = hostFromOrigin(prof.origin);
    if (prof.origin && prof.origin !== location.origin) {
      label += " — " + (prof.deviceName || host) + (host ? " (" + host + ")" : "");
    } else if (prof.deviceName && currentDeviceName && prof.deviceName !== currentDeviceName) {
      label += " — " + prof.deviceName;
    }
    return label;
  }
  function renderProfileBar() {
    const p = panelEl;
    if (!p) return;
    const sel = p.querySelector("[data-ug-profile-select]");
    if (sel) {
      sel.innerHTML = "";
      for (const prof of store.profiles) {
        const opt = document.createElement("option");
        opt.value = prof.id;
        opt.textContent = profileOptionLabel(prof);
        sel.appendChild(opt);
      }
      sel.value = activeProfileId || "";
    }
    updateProfileInfo();
  }
  function updateProfileInfo() {
    const p = panelEl;
    if (!p) return;
    const info = p.querySelector("[data-ug-profile-info]");
    if (!info) return;
    const dn = currentDeviceName || effectiveDeviceName();
    let html = "Экран: <b>" + escHtml(dn) + "</b> · " + escHtml(location.host) + " · профилей: " + store.profiles.length;
    const prof = activeProfile();
    if (prof && ((prof.origin && prof.origin !== location.origin) || (prof.deviceName && prof.deviceName !== dn))) {
      const where = [prof.deviceName, hostFromOrigin(prof.origin)].filter(Boolean).join(" · ");
      html += '<br><span class="ug-profile-warn">Профиль создан для другого экрана' + (where ? " (" + escHtml(where) + ")" : "") + " — назначения могут не совпадать с правилами.</span>";
    }
    info.innerHTML = html;
  }

  function updateSelectionUi() {
    const p = panelEl;
    if (!p) return;
    const sel = getSelectedRecords();
    const assignable = sel.filter(isAssignableRecord);
    let assignedCount = 0;
    for (const r of assignable) {
      const sid = state.assignments[String(r.get("guid"))];
      if (sid && getSection(sid)) assignedCount++;
    }
    const countEl = p.querySelector("[data-ug-sel-count]");
    if (countEl) countEl.textContent = String(sel.length);
    const note = p.querySelector("[data-ug-sel-note]");
    if (note) {
      let txt = "";
      if (!sel.length) txt = "Выделите правила в таблице, затем назначайте их в секции.";
      else if (!assignable.length) txt = "Среди выделенных нет локальных правил, доступных для секций.";
      else if (assignable.length !== sel.length) txt = "Можно назначить только локальные правила: " + assignable.length + " из " + sel.length + ".";
      note.textContent = txt;
      note.style.display = txt ? "" : "none";
    }
    const btnNew = p.querySelector('[data-ug-panel="new-from-selection"]');
    if (btnNew) btnNew.disabled = !assignable.length;
    const btnUn = p.querySelector('[data-ug-panel="unassign-selection"]');
    if (btnUn) btnUn.disabled = !assignedCount;
    p.querySelectorAll('[data-ug-sec-action="assign"]').forEach((b) => { b.disabled = !assignable.length; });
  }

  function updatePanelData() {
    const p = panelEl;
    if (!p) return;
    p.querySelectorAll(".ug-sec-item").forEach((row) => {
      const id = row.getAttribute("data-ug-sec-id");
      const sec = getSection(id);
      if (!sec) return;
      const cnt = row.querySelector(".ug-sec-count");
      if (cnt) cnt.textContent = String(countAssigned(id));
      const tb = row.querySelector('[data-ug-sec-action="toggle"]');
      if (tb) {
        tb.textContent = sec.collapsed ? "▸" : "▾";
        tb.title = sec.collapsed ? "Развернуть секцию" : "Свернуть секцию";
      }
      const inp = row.querySelector(".ug-sec-name");
      if (inp && document.activeElement !== inp && inp.value !== sec.name) inp.value = sec.name;
      const col = row.querySelector(".ug-sec-color");
      if (col && col.value !== sec.color) col.value = sec.color;
    });
    updateSelectionUi();
  }

  function openPanel(focusSecId, focusName) {
    if (!ctx) {
      toast("Откройте «Настройки → Межсетевой экран» в консоли UserGate");
      return;
    }
    panelOpenWanted = true;
    const p = ensurePanel();
    p.hidden = false;
    renderPanel(focusSecId, focusName);
  }
  function closePanel() {
    panelOpenWanted = false;
    if (panelEl) panelEl.hidden = true;
  }
  function togglePanel() {
    if (panelOpenWanted) closePanel(); else openPanel();
  }

  function onPanelClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const panelBtn = t.closest("[data-ug-panel]");
    if (panelBtn) {
      const act = panelBtn.getAttribute("data-ug-panel");
      if (act === "close") closePanel();
      else if (act === "new-section") {
        const sec = createSection({ name: nextSectionName() });
        if (panelEl) renderPanel(sec.id, true);
      } else if (act === "new-from-selection") {
        createSectionFromSelection();
      } else if (act === "unassign-selection") {
        const g = getSelectedAssignableGuids();
        if (g.length) { unassignGuids(g); toast("Правила убраны из секций"); }
      } else if (act === "reset") {
        confirmResetAll();
      } else if (act === "export-json") {
        exportSectionsJson();
      } else if (act === "import-json") {
        pickImportFile();
      } else if (act === "export-html") {
        exportRulesHtml(panelBtn);
      } else if (act === "profile-new") {
        createProfileInteractive();
      } else if (act === "profile-rename") {
        renameProfileInteractive();
      } else if (act === "profile-delete") {
        deleteProfileInteractive();
      } else if (act === "analysis") {
        openAnalysisWindow();
      }
      return;
    }
    const secBtn = t.closest("[data-ug-sec-action]");
    if (secBtn) {
      const row = secBtn.closest(".ug-sec-item");
      const id = row && row.getAttribute("data-ug-sec-id");
      if (!id) return;
      const sec = getSection(id);
      if (!sec) return;
      const act = secBtn.getAttribute("data-ug-sec-action");
      if (act === "assign") {
        const guids = getSelectedAssignableGuids();
        if (!guids.length) { toast("Сначала выделите локальные правила в таблице"); return; }
        assignGuids(guids, id);
        toast("Назначено правил: " + guids.length + " → «" + sec.name + "»");
      } else if (act === "toggle") {
        toggleSectionCollapse(id);
      } else if (act === "delete") {
        confirmDeleteSection(id);
      }
    }
  }
  function onPanelChange(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.hasAttribute && t.hasAttribute("data-ug-import-file")) {
      const file = t.files && t.files[0];
      if (file) { handleImportFile(file); }
      return;
    }
    if (t.hasAttribute && t.hasAttribute("data-ug-profile-select")) {
      switchProfile(t.value);
      return;
    }
    const row = t.closest(".ug-sec-item");
    if (!row) return;
    const id = row.getAttribute("data-ug-sec-id");
    const sec = getSection(id);
    if (!sec) return;
    const field = t.getAttribute("data-ug-sec-field");
    if (field === "name") {
      let v = (t.value || "").trim();
      if (!v) { v = DEFAULT_NAME; t.value = v; }
      if (v !== sec.name) updateSection(id, { name: v });
    } else if (field === "color") {
      if (/^#[0-9a-fA-F]{6}$/.test(t.value) && t.value !== sec.color) updateSection(id, { color: t.value });
    }
  }
  function onPanelKeydown(e) {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains("ug-sec-name")) return;
    if (e.key === "Enter") {
      e.preventDefault();
      t.blur();
    } else if (e.key === "Escape") {
      const row = t.closest(".ug-sec-item");
      const id = row && row.getAttribute("data-ug-sec-id");
      const sec = id && getSection(id);
      if (sec) { t.value = sec.name; t.blur(); }
    }
  }
  function initPanelDrag(p) {
    const hd = p.querySelector(".ug-panel-hd");
    if (!hd) return;
    let drag = null;
    hd.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest("[data-ug-panel]")) return;
      const r = p.getBoundingClientRect();
      p.style.left = r.left + "px";
      p.style.top = r.top + "px";
      p.style.right = "auto";
      p.style.bottom = "auto";
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      const x = Math.min(Math.max(0, e.clientX - drag.dx), Math.max(0, window.innerWidth - 80));
      const y = Math.min(Math.max(0, e.clientY - drag.dy), Math.max(0, window.innerHeight - 40));
      p.style.left = x + "px";
      p.style.top = y + "px";
    });
    window.addEventListener("mouseup", () => { drag = null; });
  }

  async function confirmDeleteSection(id) {
    const sec = getSection(id);
    if (!sec) return;
    const n = countAssigned(id);
    const ok = await showConfirm({
      title: "Удалить секцию?",
      text: n
        ? "Удалить секцию «" + sec.name + "»? Назначенные в неё правила (" + n + ") останутся в UserGate и станут вне секций."
        : "Удалить секцию «" + sec.name + "»?",
      okText: "Удалить"
    });
    if (ok) {
      deleteSection(id);
      toast("Секция «" + sec.name + "» удалена");
    }
  }
  async function confirmResetAll() {
    if (!state.sections.length && !Object.keys(state.assignments).length) return;
    const prof = activeProfile();
    const ok = await showConfirm({
      title: "Сбросить все секции?",
      text: "Будут удалены все секции и назначения правил в профиле" + (prof ? " «" + prof.name + "»" : "") + " (только в этом браузере). Правила в UserGate не изменятся.",
      okText: "Сбросить"
    });
    if (ok) { resetAll(); toast("Все секции сброшены"); }
  }

  function showConfirm(opts) {
    return new Promise((resolve) => {
      const ov = document.createElement("div");
      ov.className = "ug-modal-ov";
      const m = document.createElement("div");
      m.className = "ug-modal";
      m.innerHTML = ""
        + '<div class="ug-modal-hd">' + escHtml(opts.title || "Подтверждение") + "</div>"
        + '<div class="ug-modal-body">' + escHtml(opts.text || "") + "</div>"
        + '<div class="ug-modal-foot">'
        +   '<button type="button" class="ug-btn" data-ug-cancel>Отмена</button>'
        +   '<button type="button" class="ug-btn ug-btn-primary" data-ug-ok>' + escHtml(opts.okText || "OK") + "</button>"
        + "</div>";
      ov.appendChild(m);
      document.body.appendChild(ov);
      const done = (v) => {
        document.removeEventListener("keydown", onKey, true);
        ov.remove();
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); done(false); }
        else if (e.key === "Enter") { e.preventDefault(); done(true); }
      };
      document.addEventListener("keydown", onKey, true);
      ov.addEventListener("click", (e) => {
        if (e.target === ov) done(false);
        else if (e.target.closest("[data-ug-cancel]")) done(false);
        else if (e.target.closest("[data-ug-ok]")) done(true);
      });
      setTimeout(() => {
        const b = m.querySelector("[data-ug-ok]");
        if (b) b.focus();
      }, 10);
    });
  }

  function showPrompt(opts) {
    return new Promise((resolve) => {
      const ov = document.createElement("div");
      ov.className = "ug-modal-ov";
      const m = document.createElement("div");
      m.className = "ug-modal";
      m.innerHTML = ""
        + '<div class="ug-modal-hd">' + escHtml(opts.title || "Ввод значения") + "</div>"
        + '<div class="ug-modal-body">'
        +   (opts.label ? '<div class="ug-modal-label">' + escHtml(opts.label) + "</div>" : "")
        +   '<input type="text" class="ug-modal-input" maxlength="80" spellcheck="false" autocomplete="off">'
        + "</div>"
        + '<div class="ug-modal-foot">'
        +   '<button type="button" class="ug-btn" data-ug-cancel>Отмена</button>'
        +   '<button type="button" class="ug-btn ug-btn-primary" data-ug-ok>' + escHtml(opts.okText || "OK") + "</button>"
        + "</div>";
      ov.appendChild(m);
      document.body.appendChild(ov);
      const inp = m.querySelector(".ug-modal-input");
      inp.value = opts.value || "";
      const done = (v) => {
        document.removeEventListener("keydown", onKey, true);
        ov.remove();
        resolve(v);
      };
      const submit = () => {
        const v = (inp.value || "").trim();
        if (!v) { inp.focus(); return; }
        done(v.slice(0, 80));
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); done(null); }
        else if (e.key === "Enter") { e.preventDefault(); submit(); }
      };
      document.addEventListener("keydown", onKey, true);
      ov.addEventListener("click", (e) => {
        if (e.target === ov) done(null);
        else if (e.target.closest("[data-ug-cancel]")) done(null);
        else if (e.target.closest("[data-ug-ok]")) submit();
      });
      setTimeout(() => {
        try { inp.focus(); inp.select(); } catch (e) { /* ignore */ }
      }, 20);
    });
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = `
      .ug-hdr { padding: 0; }
      .ug-layer-label { font-size: 11px; line-height: 14px; font-weight: 700; color: #5b6570; letter-spacing: .2px; margin: 2px 0 4px 2px; }
      .ug-layer-label-sub { color: #98a2ad; font-weight: 600; }
      .ug-section-hd { display: flex; align-items: center; gap: 6px; height: 30px; line-height: 30px; padding: 0 6px 0 4px; margin: 2px 0 1px 0; border-radius: 3px; background: #eef3fb; border-left: 4px solid var(--ug-color, #2f80ed); color: #1f2d3d; font-weight: 700; font-size: 13px; box-sizing: border-box; user-select: none; }
      .ug-section-hd.ug-collapsed { background: #f1f3f5; }
      .ug-section-hd.ug-drop-target { background: #dbeafe !important; box-shadow: inset 0 0 0 2px var(--ug-color, #2f80ed); }
      .ug-section-hd.ug-drop-target::after { content: "отпустите, чтобы назначить"; margin-left: 10px; font-weight: 400; font-size: 11px; color: #1d4ed8; white-space: nowrap; }
      .ug-section-toggle { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 22px; flex: 0 0 18px; cursor: pointer; font-size: 13px; color: #4a5a6a; border-radius: 2px; }
      .ug-section-toggle:hover { background: rgba(0,0,0,.08); }
      .ug-section-dot { width: 10px; height: 10px; border-radius: 50%; flex: 0 0 10px; background: var(--ug-color, #2f80ed); box-shadow: inset 0 0 0 1px rgba(0,0,0,.12); }
      .ug-section-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 720px; color: #1f2d3d; }
      .ug-section-count { font-weight: 600; font-size: 11px; line-height: 18px; color: #5b6b7c; background: rgba(0,0,0,.07); border-radius: 9px; padding: 0 7px; flex: 0 0 auto; }
      .ug-section-sub { font-weight: 400; font-size: 11px; color: #7b8794; }
      .ug-section-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 22px; margin-left: 2px; border-radius: 3px; cursor: pointer; color: #4a5a6a; font-size: 16px; line-height: 1; opacity: .7; font-weight: 700; }
      .ug-section-btn:hover { background: rgba(0,0,0,.09); opacity: 1; }
      tr.x-grid-row.ug-row-in-collapsed { display: none !important; }
      tr.x-grid-row.ug-flag-high td:first-child { box-shadow: inset 4px 0 0 #e5484d; }
      tr.x-grid-row.ug-flag-warn td:first-child { box-shadow: inset 4px 0 0 #f2994a; }
      tr.x-grid-row.ug-flag-info td:first-child { box-shadow: inset 4px 0 0 #7aa7d9; }

      #ug-sec-panel { position: fixed; top: 120px; right: 20px; width: 400px; max-width: calc(100vw - 24px); max-height: calc(100vh - 140px); z-index: 5000; background: #fff; border: 1px solid #cfd6dd; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,.22); display: flex; flex-direction: column; font: 13px/1.35 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1f2d3d; text-align: left; }
      #ug-sec-panel[hidden] { display: none !important; }
      #ug-sec-panel * { box-sizing: border-box; }
      #ug-sec-panel .ug-panel-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; background: #f4f6f8; border-bottom: 1px solid #dfe4e9; border-radius: 6px 6px 0 0; cursor: move; user-select: none; font-weight: 700; font-size: 14px; line-height: 1.3; }
      #ug-sec-panel .ug-icon-btn { border: 0; background: transparent; cursor: pointer; font-size: 15px; line-height: 1; color: #5b6570; padding: 2px 6px; border-radius: 3px; }
      #ug-sec-panel .ug-icon-btn:hover { background: rgba(0,0,0,.08); }
      #ug-sec-panel .ug-panel-body { padding: 10px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
      #ug-sec-panel .ug-notice { font-size: 11.5px; line-height: 1.35; color: #6b7683; background: #f6f8fa; border: 1px solid #e3e8ed; border-radius: 4px; padding: 6px 8px; }
      #ug-sec-panel .ug-profile-box { border: 1px solid #dfe4e9; border-radius: 4px; padding: 8px; background: #f8fafc; display: flex; flex-direction: column; gap: 5px; }
      #ug-sec-panel .ug-profile-line { display: flex; align-items: center; gap: 5px; }
      #ug-sec-panel .ug-profile-lbl { font-size: 12px; font-weight: 600; color: #3d4852; white-space: nowrap; }
      #ug-sec-panel .ug-profile-select { flex: 1 1 auto; min-width: 0; height: 26px; border: 1px solid #c3ccd5; border-radius: 3px; background: #fff; color: #1f2d3d; font: inherit; font-size: 12.5px; padding: 2px 6px; margin: 0; }
      #ug-sec-panel .ug-profile-select:focus { outline: none; border-color: #1677ff; box-shadow: 0 0 0 2px rgba(22,119,255,.15); }
      #ug-sec-panel .ug-mini-btn { flex: 0 0 auto; width: 24px; height: 24px; border: 1px solid #c3ccd5; border-radius: 3px; background: #fff; color: #3d4852; font: 13px/1 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; cursor: pointer; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
      #ug-sec-panel .ug-mini-btn:hover { background: #eef3f8; border-color: #9fb0c0; }
      #ug-sec-panel .ug-profile-info { font-size: 11px; line-height: 1.35; color: #6b7683; }
      #ug-sec-panel .ug-profile-warn { color: #8a6d3b; }
      #ug-sec-panel .ug-sel-box { border: 1px solid #e3e8ed; border-radius: 4px; padding: 8px; background: #fafbfc; display: flex; flex-direction: column; gap: 6px; }
      #ug-sec-panel .ug-sel-line { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      #ug-sec-panel .ug-sel-hint { font-size: 11px; color: #7b8794; }
      #ug-sec-panel .ug-sel-note { font-size: 11.5px; color: #8a6d3b; }
      #ug-sec-panel .ug-sel-actions { display: flex; gap: 6px; flex-wrap: wrap; }
      #ug-sec-panel .ug-btn { font: inherit; font-size: 12px; line-height: 1.4; padding: 4px 9px; border-radius: 3px; border: 1px solid #c3ccd5; background: #fff; color: #1f2d3d; cursor: pointer; }
      #ug-sec-panel .ug-btn:hover:not(:disabled) { background: #f1f5f9; border-color: #9fb0c0; }
      #ug-sec-panel .ug-btn:disabled { opacity: .45; cursor: default; }
      #ug-sec-panel .ug-btn-primary { background: #1677ff; border-color: #1677ff; color: #fff; }
      #ug-sec-panel .ug-btn-primary:hover:not(:disabled) { background: #0f66e0; border-color: #0f66e0; }
      #ug-sec-panel .ug-btn-danger { background: #fff; border-color: #e0a0a0; color: #b42318; }
      #ug-sec-panel .ug-btn-danger:hover:not(:disabled) { background: #fef2f2; }
      #ug-sec-panel .ug-sections-list { display: flex; flex-direction: column; gap: 6px; }
      #ug-sec-panel .ug-sec-item { display: flex; align-items: center; gap: 6px; padding: 5px 6px; border: 1px solid #e3e8ed; border-radius: 4px; background: #fff; }
      #ug-sec-panel .ug-sec-item.ug-sec-focus { box-shadow: 0 0 0 2px rgba(22,119,255,.35); border-color: #1677ff; }
      #ug-sec-panel .ug-sec-color { width: 24px; height: 24px; padding: 0; border: 1px solid #c3ccd5; border-radius: 4px; background: #fff; cursor: pointer; flex: 0 0 24px; }
      #ug-sec-panel .ug-sec-name { flex: 1 1 auto; min-width: 0; width: auto; height: 24px; border: 1px solid #d5dbe1; border-radius: 3px; padding: 2px 6px; font: inherit; font-size: 12.5px; color: #1f2d3d; background: #fff; margin: 0; }
      #ug-sec-panel .ug-sec-name:focus { outline: none; border-color: #1677ff; box-shadow: 0 0 0 2px rgba(22,119,255,.15); }
      #ug-sec-panel .ug-sec-count { font-size: 11px; color: #5b6b7c; background: #eef1f4; border-radius: 9px; padding: 1px 7px; flex: 0 0 auto; min-width: 22px; text-align: center; }
      #ug-sec-panel .ug-sec-actions { display: flex; gap: 3px; flex: 0 0 auto; }
      #ug-sec-panel .ug-sec-actions .ug-btn { padding: 3px 7px; font-size: 11.5px; }
      #ug-sec-panel .ug-empty { color: #8a96a3; font-size: 12px; text-align: center; padding: 10px 6px; border: 1px dashed #d5dbe1; border-radius: 4px; }
      #ug-sec-panel .ug-panel-foot { display: flex; justify-content: space-between; gap: 8px; padding-top: 2px; }
      #ug-sec-panel .ug-panel-tools { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 8px; border-top: 1px solid #eef1f4; }

      #ug-analysis { position: fixed; left: 310px; top: 120px; width: 660px; max-width: calc(100vw - 24px); max-height: calc(100vh - 150px); z-index: 5100; background: #fff; border: 1px solid #cfd6dd; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,.25); display: flex; flex-direction: column; font: 13px/1.4 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1f2d3d; text-align: left; }
      #ug-analysis[hidden] { display: none !important; }
      #ug-analysis * { box-sizing: border-box; }
      #ug-analysis .ug-an-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; background: #f4f6f8; border-bottom: 1px solid #dfe4e9; border-radius: 6px 6px 0 0; cursor: move; user-select: none; font-weight: 700; font-size: 14px; line-height: 1.3; }
      #ug-analysis .ug-an-hd-btns { display: flex; gap: 2px; }
      #ug-analysis .ug-icon-btn { border: 0; background: transparent; cursor: pointer; font-size: 15px; line-height: 1; color: #5b6570; padding: 2px 6px; border-radius: 3px; }
      #ug-analysis .ug-icon-btn:hover:not(:disabled) { background: rgba(0,0,0,.08); }
      #ug-analysis .ug-icon-btn:disabled { opacity: .4; cursor: default; }
      #ug-analysis .ug-an-body { padding: 10px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 9px; }
      #ug-analysis .ug-an-status { font-size: 11.5px; color: #6b7683; }
      #ug-analysis .ug-an-stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 6px; }
      #ug-analysis .ug-an-stat { border: 1px solid #e3e8ed; border-radius: 4px; padding: 5px 8px; background: #fafbfc; min-width: 0; }
      #ug-analysis .ug-an-stat b { display: block; font-size: 15px; line-height: 1.25; color: #1f2d3d; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #ug-analysis .ug-an-stat span { display: block; font-size: 10.5px; line-height: 1.3; color: #6b7683; }
      #ug-analysis .ug-an-stat-warn { border-color: #f0d0a0; background: #fffaf2; }
      #ug-analysis .ug-an-stat-warn b { color: #a15c00; }
      #ug-analysis .ug-an-stat-high { border-color: #f0b5b0; background: #fff6f5; }
      #ug-analysis .ug-an-stat-high b { color: #b42318; }
      #ug-analysis .ug-an-filters { display: flex; flex-wrap: wrap; gap: 5px; }
      #ug-analysis .ug-btn { font: inherit; font-size: 11.5px; line-height: 1.4; padding: 3px 8px; border-radius: 3px; border: 1px solid #c3ccd5; background: #fff; color: #1f2d3d; cursor: pointer; }
      #ug-analysis .ug-btn:hover:not(:disabled) { background: #f1f5f9; border-color: #9fb0c0; }
      #ug-analysis .ug-btn:disabled { opacity: .45; cursor: default; }
      #ug-analysis .ug-an-filter-active { background: #1677ff; border-color: #1677ff; color: #fff; }
      #ug-analysis .ug-an-filter-active:hover:not(:disabled) { background: #0f66e0; border-color: #0f66e0; }
      #ug-analysis .ug-an-sec-title, #ug-analysis .ug-an-list-title { font-size: 11.5px; font-weight: 600; color: #5b6570; margin-bottom: 3px; }
      #ug-analysis .ug-an-sec-chips { display: flex; flex-wrap: wrap; gap: 5px; }
      #ug-analysis .ug-an-sec-chip { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; padding: 2px 7px; border-radius: 10px; background: #f1f4f7; border: 1px solid #dde3e9; white-space: nowrap; }
      #ug-analysis .ug-an-sec-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ug-color, #2f80ed); display: inline-block; }
      #ug-analysis .ug-an-sec-chip b { font-weight: 600; }
      #ug-analysis .ug-an-sec-warn { color: #a15c00; font-size: 11px; }
      #ug-analysis .ug-an-sec-chip.ug-an-sec-outside { background: #f7f8fa; color: #5b6570; }
      #ug-analysis .ug-an-list { display: flex; flex-direction: column; gap: 6px; }
      #ug-analysis .ug-an-rule { border: 1px solid #e3e8ed; border-left: 4px solid #cbd5df; border-radius: 4px; background: #fff; padding: 6px 8px; }
      #ug-analysis .ug-an-rule-high { border-left-color: #e5484d; }
      #ug-analysis .ug-an-rule-warn { border-left-color: #f2994a; }
      #ug-analysis .ug-an-rule-info { border-left-color: #7aa7d9; }
      #ug-analysis .ug-an-rule-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 7px; }
      #ug-analysis .ug-an-pos { font-weight: 700; color: #5b6570; font-size: 12px; white-space: nowrap; }
      #ug-analysis .ug-an-name { font-weight: 600; color: #1f2d3d; font-size: 12.5px; word-break: break-word; }
      #ug-analysis .ug-an-meta { font-size: 10.5px; color: #7b8794; flex: 1 1 auto; min-width: 120px; }
      #ug-analysis .ug-an-show { flex: 0 0 auto; padding: 1px 7px; font-size: 11px; }
      #ug-analysis .ug-an-flags { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
      #ug-analysis .ug-an-flag { font-size: 11.5px; line-height: 1.35; color: #3d4852; }
      #ug-analysis .ug-an-sev-badge { display: inline-block; font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 3px; margin-right: 5px; font-weight: 600; vertical-align: 1px; }
      #ug-analysis .ug-an-flag-high .ug-an-sev-badge { background: #fdecea; color: #b42318; }
      #ug-analysis .ug-an-flag-warn .ug-an-sev-badge { background: #fff4e0; color: #a15c00; }
      #ug-analysis .ug-an-flag-info .ug-an-sev-badge { background: #e8f1ff; color: #1d5bbf; }
      #ug-analysis .ug-an-empty { color: #8a96a3; font-size: 12px; text-align: center; padding: 12px 6px; border: 1px dashed #d5dbe1; border-radius: 4px; }
      #ug-analysis .ug-an-foot { font-size: 10.5px; line-height: 1.4; color: #8a96a3; border-top: 1px solid #eef1f4; padding-top: 6px; }

      @media (max-width: 1420px) {
        #ug-analysis { left: 12px; width: min(620px, max(280px, calc(100vw - 452px))); }
      }
      @media (max-width: 720px) {
        #ug-sec-panel { right: 12px; width: calc(100vw - 24px); }
      }

      .ug-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: rgba(31,45,61,.94); color: #fff; font: 13px/1.4 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; padding: 8px 14px; border-radius: 4px; z-index: 50000; box-shadow: 0 4px 16px rgba(0,0,0,.25); max-width: 70vw; display: none; }

      .ug-modal-ov { position: fixed; inset: 0; background: rgba(15,23,42,.42); z-index: 45000; display: flex; align-items: center; justify-content: center; }
      .ug-modal { background: #fff; width: 420px; max-width: calc(100vw - 40px); border-radius: 6px; box-shadow: 0 12px 40px rgba(0,0,0,.3); font: 13px/1.45 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1f2d3d; overflow: hidden; }
      .ug-modal-hd { padding: 11px 14px; font-weight: 700; font-size: 14px; background: #f4f6f8; border-bottom: 1px solid #dfe4e9; }
      .ug-modal-body { padding: 14px; }
      .ug-modal-label { font-size: 12px; color: #5b6570; margin-bottom: 6px; }
      .ug-modal-input { width: 100%; height: 32px; border: 1px solid #c3ccd5; border-radius: 4px; padding: 4px 8px; font: 13px/1.3 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1f2d3d; box-sizing: border-box; margin: 0; background: #fff; }
      .ug-modal-input:focus { outline: none; border-color: #1677ff; box-shadow: 0 0 0 2px rgba(22,119,255,.16); }
      .ug-modal-foot { padding: 10px 14px; display: flex; justify-content: flex-end; gap: 8px; border-top: 1px solid #eef1f4; }
      .ug-modal-foot .ug-btn { font: inherit; font-size: 12.5px; padding: 5px 12px; border-radius: 3px; border: 1px solid #c3ccd5; background: #fff; color: #1f2d3d; cursor: pointer; }
      .ug-modal-foot .ug-btn:hover { background: #f1f5f9; }
      .ug-modal-foot .ug-btn-primary { background: #1677ff; border-color: #1677ff; color: #fff; }
      .ug-modal-foot .ug-btn-primary:hover { background: #0f66e0; }
    `;
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function toast(text) {
    ensureStyle();
    if (!toastEl || !document.body.contains(toastEl)) {
      toastEl = document.createElement("div");
      toastEl.className = "ug-toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (toastEl) toastEl.style.display = "none"; }, 2800);
  }

  // ------------------------------------------------------------------ запуск / опрос
  let pollStarted = false;
  function pollTick() {
    try { pollTickInner(); } catch (e) {
      lastError = String((e && e.stack) || e);
      pollErrCount++;
      if (pollErrCount <= 3) console.warn("[UG Sections] pollTick error", e);
    }
  }
  // Небольшой отладочный API (не используется логикой расширения)
  window.__ugSectionsDebug = function () {
    return {
      hasExt: !!(window.Ext && window.Ext.ComponentQuery),
      pageEl: !!document.getElementById("utm-page-firewallrules"),
      ctx: ctx ? { gridId: ctx.grid && ctx.grid.id, alive: !!(ctx.grid && !ctx.grid.isDestroyed) } : null,
      storeLoaded: storeLoaded,
      deviceName: currentDeviceName,
      contextKey: currentContextKey,
      activeProfileId: activeProfileId,
      activeProfileName: activeProfile() ? activeProfile().name : null,
      profiles: store.profiles.map((p) => ({ id: p.id, name: p.name, sections: p.sections.length, assignments: Object.keys(p.assignments).length })),
      sections: state.sections.length,
      assignments: Object.keys(state.assignments).length,
      analysisBusy: analysisBusy,
      analysisError: analysisError,
      analysis: analysis ? {
        generatedAt: analysis.generatedAt,
        summary: analysis.summary,
        countsByCode: analysis.countsByCode,
        items: analysis.items.map((it) => ({ key: it.key, position: it.position, name: it.name, flags: it.flags.map((f) => ({ code: f.code, severity: f.severity, detail: f.detail })) }))
      } : null,
      pollStarted: pollStarted,
      fullRender: !!(ctx && ctx.view && ctx.view.bufferedRenderer && ctx.view.bufferedRenderer.__ugFullRender),
      lastError: lastError,
      pollErrCount: pollErrCount
    };
  };
  function pollTickInner() {
    if (storeLoaded) {
      try { maybeInitContextProfile(false); } catch (e) { /* ignore */ }
    }
    if (!window.Ext) return;
    let grid = null;
    try { grid = findRulesGrid(); } catch (e) { grid = null; }
    if (grid) {
      if (!ctx || ctx.grid !== grid || ctx.grid.isDestroyed) {
        attachGrid(grid);
        if (storeLoaded) { try { maybeInitContextProfile(true); } catch (e) { /* ignore */ } }
      } else {
        try {
          const gr = ctx.store.getGrouper && ctx.store.getGrouper();
          if (!gr || !gr.__ugPatched) {
            if (patchGrouper(ctx.store)) refreshGrid();
          }
        } catch (e) { /* ignore */ }
        try { if (ctx.view && !ctx.view.__ugDnDPatched) patchDragDrop(ctx.view); } catch (e) { /* ignore */ }
      }
    } else {
      if (ctx) ctx = null;
      if (panelOpenWanted) {
        panelOpenWanted = false;
        if (panelEl) panelEl.hidden = true;
      }
    }
  }
  function start() {
    if (pollStarted) return;
    pollStarted = true;
    ensureStyle();
    loadInitialStore();
    setTimeout(() => { if (!loadStarted) loadInitialStore(); }, 500);
    setInterval(pollTick, POLL_MS);
    pollTick();
  }
  function looksLikeUserGatePage() {
    try {
      if (document.getElementById("utm-page-firewallrules")) return true;
      if (window.Entensys) return true;
      if (/UserGate/i.test(document.title || "")) return true;
      if ((location.pathname || "").indexOf("/utm/") === 0) return true;
      if (document.querySelector && document.querySelector('script[src*="console-utm-webui"], link[href*="console-utm-webui"]')) return true;
    } catch (e) { /* ignore */ }
    return false;
  }
  start();
})();
