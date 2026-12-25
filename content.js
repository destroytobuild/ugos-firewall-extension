/* UserGate NGFW — Секции правил.
 * Content script (ISOLATED world): мост между страницей (page.js в MAIN world)
 * и chrome.storage.local.
 *
 * Вся конфигурация (профили разных межсетевых экранов + привязка активного
 * профиля к контексту «origin + имя устройства») хранится в одном ключе
 * ugSectionsStore:v2. Старый формат ugSections:v1:<origin> передаётся
 * странице для однократной миграции.
 */
(() => {
  "use strict";
  if (window.__ugSectionsBridgeInstalled) return;
  window.__ugSectionsBridgeInstalled = true;

  const STORE_KEY = "ugSectionsStore:v2";
  const LEGACY_KEY = "ugSections:v1:" + location.origin;

  function sendToPage(msg) {
    window.postMessage(Object.assign({ __ugSections: true, dir: "toPage" }, msg), "*");
  }

  // Запросы из page.js
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.__ugSections !== true || m.dir !== "toContent") return;

    if (m.type === "load") {
      chrome.storage.local.get([STORE_KEY, LEGACY_KEY], (res) => {
        if (chrome.runtime.lastError) {
          sendToPage({ type: "loadResult", id: m.id, store: null, legacy: null, error: chrome.runtime.lastError.message });
        } else {
          sendToPage({
            type: "loadResult",
            id: m.id,
            store: res[STORE_KEY] || null,
            legacy: res[LEGACY_KEY] || null
          });
        }
      });
    } else if (m.type === "save") {
      const payload = {};
      payload[STORE_KEY] = m.store;
      chrome.storage.local.set(payload, () => {
        sendToPage({ type: "saveResult", id: m.id, ok: !chrome.runtime.lastError });
      });
    }
  });

  // Изменения из других вкладок
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORE_KEY]) return;
    sendToPage({ type: "changedStore", store: changes[STORE_KEY].newValue || null });
  });

  // Клик по иконке расширения
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "ug-toggle-panel") {
      sendToPage({ type: "togglePanel" });
    }
  });

  sendToPage({ type: "bridgeReady" });
})();
