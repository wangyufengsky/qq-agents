const interval = 10000;
const viewLifetime = 45000;
const reconnect = "连接不稳，恢复后会自动重新验证。";
const expired = "连接验证已到期，请重新读取。";
const concealed = new WeakMap();

export function projectionAccessDenied(response) {
  return [401, 403, 410].includes(response.status);
}

export function createProjectionPoll({ root, read, clear, onHide, onShow }) {
  const notice = document.createElement("aside");
  notice.className = "home-connection-notice";
  notice.setAttribute("role", "status");
  let timer, expiry, deadline, request;
  let failures = 0;
  let blockers = concealed.get(root);
  if (!blockers) {
    blockers = new Set();
    concealed.set(root, blockers);
    root.addEventListener(
      "cancel",
      (event) => {
        if (blockers.size) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );
  }

  function conceal(hide) {
    if (hide) blockers.add(notice);
    else blockers.delete(notice);
    root.toggleAttribute("data-connection-hidden", Boolean(blockers.size));
  }

  function present(node) {
    const current = root.querySelector(".home-connection-notice");
    if (current !== node) current?.remove();
    (root.querySelector("dialog[open]") || root).append(node);
  }

  function removeNotice() {
    if (!notice.isConnected) return;
    notice.remove();
    if (blockers.size) present(blockers.values().next().value);
  }

  function reset() {
    clearTimeout(timer);
    clearTimeout(expiry);
    deadline = undefined;
    failures = 0;
    request?.controller.abort();
    request = undefined;
    conceal(false);
    removeNotice();
  }

  function invalidate(message, options) {
    reset();
    clear(message, options);
  }

  function renew() {
    failures = 0;
    conceal(false);
    removeNotice();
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
    const current = root.querySelector(".home-connection-notice");
    globalThis.showRetryNotice(
      notice,
      hide ? "连接中断，已暂时隐藏页面。" : reconnect,
      retry,
    );
    if (current === notice || !blockers.has(current)) present(notice);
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
      request?.controller.abort();
      request = undefined;
      onHide?.();
    } else {
      onShow?.();
      void refresh();
    }
  }

  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) visible();
  });
  window.addEventListener("online", visible);

  return { refresh, renew, reset, invalidate, failed };
}
