/* UserGate NGFW — Секции правил.
 * Service worker: по клику на иконку расширения просит content-script
 * активной вкладки показать/скрыть панель секций.
 */
chrome.action.onClicked.addListener((tab) => {
  if (!tab || typeof tab.id !== "number") return;
  chrome.tabs.sendMessage(tab.id, { type: "ug-toggle-panel" }).catch(() => {
    /* На странице нет content-script (не UserGate / не https) — молча игнорируем. */
  });
});
