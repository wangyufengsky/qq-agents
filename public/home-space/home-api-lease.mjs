import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

const hints = {
  HOME_REVISION_CONFLICT:
    "布局已有新版本，请重读后核对，旧草稿没有覆盖新布置。",
  HOME_ROSTER_CONFLICT: "居民列表已变化，请重读后再布置。",
  HOME_REQUEST_CONFLICT: "这个保存请求与已处理的内容不同，请重读后再操作。",
  HOME_LAYOUT_BOUNDS: "部分纸片超出纸板，请缩小或调整位置。",
  HOME_LAYOUT_OVERLAP: "家具重叠过多，请调整位置。",
  HOME_SCENE_INVALID: "布置不符合素材或配置规则。",
  HOME_ITEM_CONFLICT: "条目已变化，请重新读取后核对。",
  HOME_IDENTITY_CHANGED: "房间身份已变化，请重新读取。",
  HOME_WRITE_DENIED: "当前没有修改此空间的权限。",
  HOME_ROOM_NOT_FOUND: "房间已不存在，请返回走廊。",
  UPDATE_IN_PROGRESS: "服务维护中，请稍后重试。",
};

function readCredential() {
  try {
    return sessionStorage.getItem("qq-unified-token") || "";
  } catch {
    return "";
  }
}

export function createHomeApi({ onInvalid, onIdentityChanged }) {
  let generation = 0;
  let projectionCredential;
  function invalidate(message) {
    onInvalid(message);
    throw Error("UNAUTHORIZED");
  }

  async function api(url, body, method, signal, poll) {
    const start = generation;
    const credential = readCredential();
    if (!credential) invalidate("请先在管理台登录，再返回小窝。");
    if (projectionCredential && projectionCredential !== credential)
      invalidate("登录已变化，请重新读取。");

    let result;
    try {
      const options = {
        method: method || (body === undefined ? "GET" : "POST"),
        headers: {
          "x-admin-token": credential,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
        signal: homeRequestSignal(signal),
      };
      result = poll
        ? await poll.fetch(url, options)
        : { response: await fetch(url, options) };
    } catch {
      throw Error("连接中断，请重试。");
    }
    function check(response) {
      if (start !== generation || signal?.aborted)
        throw Error("HOME_VIEW_EXPIRED");
      if (projectionAccessDenied(response) || credential !== readCredential())
        invalidate("登录已失效或当前没有权限，请重新登录。");
    }
    const { response } = result;
    check(response);
    if (response.status === 304) return result;
    const value = poll && response.ok ? result.value : await response.json();
    check(response);
    if (!response.ok) {
      const code = value.error;
      if (
        method === undefined &&
        body === undefined &&
        ["HOME_IDENTITY_CHANGED", "HOME_ROOM_NOT_FOUND"].includes(code)
      )
        onIdentityChanged(hints[code]);
      const error = Error(hints[code] || "请求失败，请重新读取后重试。");
      error.code = code;
      throw error;
    }
    return poll ? result : value;
  }

  return {
    api,
    pinCredential() {
      projectionCredential = readCredential();
    },
    reset() {
      generation++;
      projectionCredential = undefined;
    },
  };
}

const contentLifetime = 15000;

export function createRoomContentLease(onExpire) {
  let timer;
  let deadline;
  function reset() {
    clearTimeout(timer);
    deadline = undefined;
  }
  return {
    reset,
    expired() {
      if (deadline === undefined || Date.now() < deadline) return false;
      onExpire();
      return true;
    },
    renew() {
      clearTimeout(timer);
      deadline = Date.now() + contentLifetime;
      timer = setTimeout(onExpire, contentLifetime);
    },
  };
}
