import { element, panel, updateRows } from "./astral-map.mjs";
import { projectionAccessDenied } from "./projection-poll.mjs";

export function createAstralAdminChat({ credential, hideAccess, refresh }) {
  let roomComposer;

  function createRoomComposer(connectionId) {
    const form = element("form", { class: "astral-actions" });
    const input = element("textarea", {
      "aria-label": "管理员发言",
      maxlength: "1000",
      required: "",
      placeholder: "对屋里的居民说…",
    });
    const send = element("button", { type: "submit" }, "发言");
    const status = element("p", { role: "status" });
    let requestId;
    input.oninput = () => {
      requestId = undefined;
      status.textContent = "";
    };
    form.append(input, send, status);
    form.onsubmit = async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      send.disabled = input.disabled = true;
      requestId ??= crypto.randomUUID();
      try {
        const response = await fetch("/api/desktop-home/message", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-admin-token": credential(),
          },
          body: JSON.stringify({
            requestId,
            text,
            connectionId,
          }),
        });
        if (projectionAccessDenied(response)) return hideAccess();
        const result = await response.json();
        if (!response.ok || result.worldReceipt?.status !== "succeeded")
          throw Error();
        input.value = "";
        requestId = undefined;
        status.textContent = "已发表。";
        await refresh();
      } catch {
        status.textContent = "尚未确认发表。保留原文重试会查询同一笔发言。";
      } finally {
        send.disabled = input.disabled = false;
      }
    };
    return form;
  }

  function mount(aside) {
    const chat = panel("桌边对话");
    const messagesList = element("ul", { class: "astral-list" });
    chat.append(messagesList);
    aside.append(chat);
    let signatureOfMessages;

    return function update(
      { door, messages, connectionId },
      worldId,
      token,
      residentNames,
    ) {
      const entries = (messages ?? []).map((message) => ({
        key: String(message.eventSeq),
        author: message.speaker.administrator
          ? "管理员"
          : (residentNames.get(message.speaker.agentId) ??
            message.speaker.agentId),
        text: message.text,
      }));
      const signature = JSON.stringify(entries);
      if (signature !== signatureOfMessages) {
        updateRows(messagesList, entries, ({ key, author, text }, previous) => {
          if (previous) {
            if (previous.firstElementChild.textContent !== author)
              previous.firstElementChild.textContent = author;
            if (previous.lastElementChild.textContent !== text)
              previous.lastElementChild.textContent = text;
            return previous;
          }
          const item = element("li", { "data-key": key, "data-event": key });
          item.append(element("strong", {}, author), element("p", {}, text));
          return item;
        });
        signatureOfMessages = signature;
      }
      const key =
        door?.online && JSON.stringify([worldId, token, connectionId]);
      if (roomComposer && roomComposer.key !== key) {
        roomComposer.form.remove();
        roomComposer = undefined;
      }
      if (key) {
        roomComposer ??= { key, form: createRoomComposer(connectionId) };
        if (roomComposer.form.parentNode !== chat)
          chat.append(roomComposer.form);
      }
    };
  }

  function clear() {
    roomComposer = undefined;
  }

  return { mount, clear };
}
