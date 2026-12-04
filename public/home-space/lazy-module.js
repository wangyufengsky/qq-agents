(() => {
  const assets = new Map();
  const pending = new WeakMap();

  class BrowserConnectionError extends Error {}

  async function fetchBrowserResponse(url, options) {
    const request = new Request(new URL(url, location.href), options);
    try {
      return await fetch(request);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new BrowserConnectionError("连接中断，请重试。", { cause: error });
    }
  }

  function isBrowserConnectionError(error) {
    return (
      error instanceof BrowserConnectionError ||
      error.name === "AbortError" ||
      error.name === "TimeoutError"
    );
  }

  function clearOptionalModuleNotice(status) {
    pending.get(status)?.abort();
    status.replaceChildren();
  }

  function showRetryNotice(status, message, retry, label = "重试") {
    if (!message) {
      status.replaceChildren();
      return;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = retry;
    status.replaceChildren(document.createTextNode(message + " "), button);
  }

  function insertResource(tag, attributes, url) {
    if (assets.has(url)) return assets.get(url);
    const request = new Promise((resolve, reject) => {
      const element = Object.assign(document.createElement(tag), attributes);
      element.onload = resolve;
      element.onerror = () => {
        element.remove();
        reject(new Error("OPTIONAL_ASSET_LOAD_FAILED"));
      };
      document.head.append(element);
    }).catch((error) => {
      assets.delete(url);
      throw error;
    });
    assets.set(url, request);
    return request;
  }

  async function loadOptionalModule(
    specifier,
    {
      status,
      message,
      active = () => status.isConnected,
      styles = [],
      scripts = [],
      busy,
      signal,
    },
  ) {
    const url = new URL(specifier, location.href);
    const controller = new AbortController();
    if (pending.has(status)) clearOptionalModuleNotice(status);
    pending.set(status, controller);
    const stop = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    try {
      let retryButton;
      while (active() && !stop.aborted) {
        busy?.setAttribute("aria-busy", "true");
        if (retryButton) retryButton.disabled = true;
        try {
          const results = await Promise.allSettled([
            import(url.href),
            ...styles.map((href) =>
              insertResource("link", { rel: "stylesheet", href }, href),
            ),
            ...scripts.map((src) => insertResource("script", { src }, src)),
          ]);
          if (!active() || stop.aborted) return;
          const failed = results.find(({ status }) => status === "rejected");
          if (failed) throw failed.reason;
          if (retryButton?.isConnected) showRetryNotice(status);
          return results[0].value;
        } catch (error) {
          console.error(error);
        } finally {
          if (pending.get(status) === controller)
            busy?.removeAttribute("aria-busy");
        }
        if (!active() || stop.aborted) return;
        await new Promise((resolve) => {
          function retry() {
            stop.removeEventListener("abort", retry);
            resolve();
          }
          showRetryNotice(status, message, retry);
          retryButton = status.lastElementChild;
          stop.addEventListener("abort", retry, { once: true });
        });
      }
    } finally {
      if (pending.get(status) === controller) pending.delete(status);
    }
  }

  globalThis.fetchBrowserResponse = fetchBrowserResponse;
  globalThis.isBrowserConnectionError = isBrowserConnectionError;
  globalThis.clearOptionalModuleNotice = clearOptionalModuleNotice;
  globalThis.loadOptionalModule = loadOptionalModule;
  globalThis.showRetryNotice = showRetryNotice;
})();
