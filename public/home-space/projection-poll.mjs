const interval = 10000;
const requestTimeout = 8000;
const viewLifetime = 45000;
const reconnect = "连接不稳，恢复后会自动重新验证。";
const expired = "连接验证已到期，请重新读取。";

export function homeRequestSignal(signal) {
  const timeout = AbortSignal.timeout(requestTimeout);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function createVisibleLease(lifetime, onExpire) {
  let timer, deadline, remaining;

  function pause() {
    clearTimeout(timer);
    if (deadline === undefined) return;
    remaining = Math.max(0, deadline - Date.now());
    deadline = undefined;
  }

  function resume() {
    if (remaining === undefined || deadline !== undefined) return;
    deadline = Date.now() + remaining;
    timer = setTimeout(onExpire, remaining);
  }

  function visibilityChanged() {
    if (document.hidden) pause();
    else resume();
  }

  return {
    active: () => remaining !== undefined,
    expired: () => deadline !== undefined && Date.now() >= deadline,
    renew() {
      clearTimeout(timer);
      deadline = undefined;
      remaining = lifetime;
      document.addEventListener("visibilitychange", visibilityChanged);
      visibilityChanged();
    },
    reset() {
      clearTimeout(timer);
      deadline = remaining = undefined;
      document.removeEventListener("visibilitychange", visibilityChanged);
    },
  };
}

export function projectionAccessDenied(response) {
  return [401, 403, 410].includes(response.status);
}

export function createProjectionPoll({ root, read, clear, onHide }) {
  const notice = document.createElement("aside");
  notice.className = "home-connection-notice";
  notice.setAttribute("role", "status");
  let timer, request;
  const lease = createVisibleLease(viewLifetime, () => void refresh());
  let homeDemand, validator;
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

  function registerHomeProjection(demand) {
    homeDemand = demand;
    forget();
    abandonRequest();
    return () => {
      homeDemand = undefined;
      forget();
    };
  }

  async function fetchProjection(endpoint, options) {
    const home = homeDemand?.();
    const url = new URL(endpoint, location.href);
    for (const [key, value] of home?.params ?? [])
      url.searchParams.set(key, value);
    const snapshot = validator?.url === url.href ? validator : undefined;
    const generation = validation;
    const headers = new Headers(options.headers);
    if (snapshot) headers.set("If-None-Match", snapshot.etag);
    const response = await globalThis.fetchBrowserResponse(url, {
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
      home,
      signal: options.signal,
    };
  }

  async function accept(result) {
    if (result.generation !== validation || result.signal?.aborted) return;
    if (result.etag)
      validator = { url: result.url, etag: result.etag, value: result.value };
    await result.home?.receive(result.value, result.signal);
  }

  function reset() {
    forget();
    clearTimeout(timer);
    lease.reset();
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
    lease.renew();
    if (!request && !document.hidden) {
      clearTimeout(timer);
      timer = setTimeout(refresh, interval);
    }
  }

  function failed(error, retry = refresh) {
    if (!globalThis.isBrowserConnectionError(error)) {
      console.error(error);
      globalThis.showRetryNotice(notice, "读取失败：" + error.message, retry);
      (root.querySelector("dialog[open]") || root).append(notice);
      return;
    }
    if (lease.expired()) {
      invalidate(expired, { retry: true });
      return;
    }
    if (!lease.active()) {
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

  async function refresh({ afterWrite = false } = {}) {
    if (document.hidden) return;
    if (request) {
      if (!afterWrite) return request.done;
      // A read started before the write cannot confirm the new state.
      abandonRequest();
    }
    clearTimeout(timer);
    const controller = new AbortController();
    // Queue the read so invalidation can always identify and cancel this request.
    const done = Promise.resolve().then(async () => {
      try {
        await read(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) failed(error);
      } finally {
        if (request?.controller === controller) {
          request = undefined;
          if (lease.active() && !document.hidden)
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
    registerHomeProjection,
  };
}
