(() => {
  const modules = new Map();

  function showRetryNotice(status, message, retry, label = "重试") {
    status.replaceChildren();
    if (!message) return;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = retry;
    status.append(document.createTextNode(message + " "), button);
  }

  async function loadOptionalModule(
    specifier,
    { status, message, retry, active = () => status.isConnected },
  ) {
    const source = new URL(specifier, location.href);
    const key = source.href;
    let entry = modules.get(key);
    if (!entry) {
      entry = { attempt: 0, request: null };
      modules.set(key, entry);
    }
    if (entry.attempt) source.searchParams.set("retry", entry.attempt);
    entry.request ??= import(source.href).catch(() => {
      // The browser can cache a rejected module fetch for this document.
      entry.attempt++;
      entry.request = null;
      return null;
    });
    showRetryNotice(status);
    const loaded = await entry.request;
    if (!active()) return;
    if (!loaded) {
      // A failed dependency retains its own URL even when the entry changes.
      if (entry.attempt >= 2 && navigator.onLine)
        showRetryNotice(
          status,
          message,
          () => location.reload(),
          "重新载入页面",
        );
      else showRetryNotice(status, message, retry);
    }
    return loaded;
  }

  globalThis.loadOptionalModule = loadOptionalModule;
  globalThis.showRetryNotice = showRetryNotice;
})();
