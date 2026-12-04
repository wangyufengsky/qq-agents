(() => {
  const resources = new Map();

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

  function loadResource(specifier, load) {
    const source = new URL(specifier, location.href);
    const key = source.href;
    let entry = resources.get(key);
    if (!entry) {
      entry = { attempt: 0, request: null };
      resources.set(key, entry);
    }
    if (entry.attempt) source.searchParams.set("retry", entry.attempt);
    entry.request ??= load(source.href).catch(() => {
      // Browsers can cache a failed load at its original URL.
      entry.attempt++;
      entry.request = null;
      return null;
    });
    return entry;
  }

  function insertResource(tag, attributes) {
    return new Promise((resolve, reject) => {
      const element = Object.assign(document.createElement(tag), attributes);
      element.onload = () => resolve(true);
      element.onerror = () => {
        element.remove();
        reject(new Error("OPTIONAL_ASSET_LOAD_FAILED"));
      };
      document.head.append(element);
    });
  }

  async function loadOptionalModule(
    specifier,
    {
      status,
      message,
      retry,
      active = () => status.isConnected,
      styles = [],
      scripts = [],
    },
  ) {
    const module = loadResource(specifier, (url) => import(url));
    const assets = [
      ...styles.map((url) =>
        loadResource(url, (href) =>
          insertResource("link", { rel: "stylesheet", href }),
        ),
      ),
      ...scripts.map((url) =>
        loadResource(url, (src) => insertResource("script", { src })),
      ),
    ];
    const retryButton = status.querySelector("button");
    if (retryButton) retryButton.disabled = true;
    const [loaded, ...ready] = await Promise.all([
      module.request,
      ...assets.map(({ request }) => request),
    ]);
    if (!active()) return;
    if (!loaded || ready.includes(null)) {
      // A failed module dependency can retain its URL across entry retries.
      if (!loaded && module.attempt >= 2 && navigator.onLine)
        showRetryNotice(
          status,
          message,
          () => location.reload(),
          "重新载入页面",
        );
      else showRetryNotice(status, message, retry);
      return;
    }
    if (retryButton?.isConnected) showRetryNotice(status);
    return loaded;
  }

  globalThis.loadOptionalModule = loadOptionalModule;
  globalThis.showRetryNotice = showRetryNotice;
})();
