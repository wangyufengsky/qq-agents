const interval = 10000;
const requestTimeout = 8000;
const viewLifetime = 45000;
const reconnect = "连接不稳，恢复后会自动重新验证。";
const expired = "连接验证已到期，请重新读取。";

export function homeRequestSignal(signal) {
  const timeout = AbortSignal.timeout(requestTimeout);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function projectionAccessDenied(response) {
  return [401, 403, 410].includes(response.status);
}

export function createProjectionPoll({ root, read, clear, onHide }) {
  const notice = document.createElement("aside");
  notice.className = "home-connection-notice";
  notice.setAttribute("role", "status");
  let timer, expiry, deadline, request;
  let paperDemand, validator;
  let validation = 0;
  let failures = 0;
  root.addEventListener(
    "cancel",
    (event) => {
      if (root.hasAttribute("data-connection-hidden")) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  function conceal(hide) {
    root.toggleAttribute("data-connection-hidden", hide);
  }

  function forget() {
    validator = undefined;
    validation++;
  }

  function abandonRequest() {
    request?.controller.abort();
    request = undefined;
  }

  function registerPaper(demand) {
    paperDemand = demand;
    forget();
    abandonRequest();
    return () => {
      paperDemand = undefined;
      forget();
    };
  }

  async function fetchProjection(endpoint, options) {
    const paper = paperDemand?.();
    const url = new URL(endpoint, location.href);
    for (const [key, value] of paper?.params ?? [])
      url.searchParams.set(key, value);
    const snapshot = validator?.url === url.href ? validator : undefined;
    const generation = validation;
    const headers = new Headers(options.headers);
    if (snapshot) headers.set("If-None-Match", snapshot.etag);
    const response = await fetch(url, {
      ...options,
      headers,
      cache: "no-store",
    });
    const etag = response.headers.get("etag");
    if (response.status === 304 && (!snapshot || etag !== snapshot.etag))
      throw Error("PROJECTION_NOT_VALIDATED");
    return {
      response,
      value:
        response.status === 304
          ? snapshot.value
          : response.ok
            ? await response.json()
            : undefined,
      etag,
      url: url.href,
      generation,
      paper,
      signal: options.signal,
    };
  }

  async function accept(result, { paper = true } = {}) {
    if (result.generation !== validation || result.signal?.aborted) return;
    if (result.etag)
      validator = { url: result.url, etag: result.etag, value: result.value };
    if (paper) await result.paper?.receive(result.value, result.signal);
  }

  function reset() {
    forget();
    clearTimeout(timer);
    clearTimeout(expiry);
    deadline = undefined;
    failures = 0;
    abandonRequest();
    conceal(false);
    notice.remove();
  }

  function invalidate(message, options) {
    reset();
    clear(message, options);
  }

  function renew() {
    failures = 0;
    conceal(false);
    notice.remove();
    clearTimeout(expiry);
    deadline = Date.now() + viewLifetime;
    expiry = setTimeout(
      () => invalidate(expired, { retry: true }),
      viewLifetime,
    );
    if (!request && !document.hidden) {
      clearTimeout(timer);
      timer = setTimeout(refresh, interval);
    }
  }

  function failed(retry = refresh) {
    if (!deadline) {
      invalidate("连接中断，请重新读取。", { retry: true });
      return;
    }
    const hide = ++failures >= 3;
    conceal(hide);
    globalThis.showRetryNotice(
      notice,
      hide ? "连接中断，已暂时隐藏页面。" : reconnect,
      retry,
    );
    (root.querySelector("dialog[open]") || root).append(notice);
  }

  async function refresh() {
    if (document.hidden) return;
    if (deadline && Date.now() >= deadline)
      invalidate(expired, { retry: true });
    if (request) return request.done;
    clearTimeout(timer);
    const controller = new AbortController();
    // Queue the read so invalidation can always identify and cancel this request.
    const done = Promise.resolve().then(async () => {
      try {
        await read(controller.signal);
      } catch {
        if (!controller.signal.aborted) failed();
      } finally {
        if (request?.controller === controller) {
          request = undefined;
          if (deadline && !document.hidden)
            timer = setTimeout(refresh, interval);
        }
      }
    });
    request = { controller, done };
    return done;
  }

  function visible() {
    root.toggleAttribute("data-background", document.hidden);
    if (document.hidden) {
      clearTimeout(timer);
      abandonRequest();
      onHide?.();
    } else {
      void refresh();
    }
  }

  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) visible();
  });
  window.addEventListener("online", visible);

  return {
    refresh,
    renew,
    reset,
    invalidate,
    failed,
    fetch: fetchProjection,
    accept,
    forget,
    registerPaper,
  };
}
