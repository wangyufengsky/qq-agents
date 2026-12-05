import { element as el } from "./dom.mjs";
import { areaActions } from "./area-kinds.mjs";
import { homePanels } from "./home-panels.mjs";

const shelfTabs = Object.entries(areaActions).filter(
  ([, action]) => action.shelfLabel,
);

export function createHomeReader(dialog, { context, onClose }) {
  const part = (key) => dialog.querySelector(`[data-home-reader="${key}"]`);
  const root = part("reader-content");
  const title = part("reader-title");
  const shelf = part("shelf-pages");
  let current;
  let session;

  function disposeReader({ close = false } = {}) {
    const mounted = current;
    current = undefined;
    mounted?.controller.abort();
    mounted?.dispose?.();
    root.removeAttribute("aria-busy");
    root.replaceChildren();
    title.textContent = "";
    delete dialog.dataset.kind;
    shelf.hidden = true;
    shelf.replaceChildren();
    if (close) {
      session = undefined;
      if (dialog.open) dialog.close();
    }
  }

  function show(action, selectedTitle) {
    dialog.dataset.kind = action;
    title.textContent = selectedTitle;
    if (!dialog.open) {
      session = { focus: document.activeElement };
      dialog.showModal();
    }
  }

  function prepare(action) {
    disposeReader();
    root.setAttribute("aria-busy", "true");
    show(action, "正在读取…");
  }

  function open(action) {
    disposeReader();
    const panel = homePanels[action];
    const ctx = context();
    if (areaActions[action]?.shelfLabel) {
      shelf.hidden = false;
      for (const [choice, { shelfLabel }] of shelfTabs) {
        const tab = el("button", "", shelfLabel);
        tab.type = "button";
        tab.onclick = () => {
          if (current.action === choice) return;
          open(choice);
          shelf.querySelector('[aria-current="page"]').focus();
        };
        if (action === choice) tab.setAttribute("aria-current", "page");
        shelf.append(tab);
      }
    }
    const entry = { action, controller: new AbortController() };
    current = entry;
    show(action, panel.title(ctx));
    const dispose = panel.mount(root, {
      ...ctx,
      action,
      scrollContainer: dialog,
      signal: entry.controller.signal,
      active: () => current === entry && dialog.open,
      setContentProof: (request) => (entry.contentProof = request),
    });
    if (current === entry) entry.dispose = dispose;
    else dispose?.();
  }

  function handleClose() {
    if (!session) return;
    const { focus } = session;
    disposeReader({ close: true });
    onClose(focus);
  }

  for (const id of ["close-reader", "reader-back"])
    part(id).onclick = handleClose;
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    handleClose();
  });
  // The native close event can arrive after a different reader has opened.
  dialog.addEventListener("close", () => {
    if (!dialog.open) handleClose();
  });
  const backdrop = (event) => {
    if (event.target !== dialog) return false;
    const { top, right, bottom, left } = dialog.getBoundingClientRect();
    return (
      event.clientX < left ||
      event.clientX >= right ||
      event.clientY < top ||
      event.clientY >= bottom
    );
  };
  let pressedBackdrop;
  dialog.addEventListener("pointerdown", (event) => {
    pressedBackdrop = backdrop(event);
  });
  dialog.addEventListener("click", (event) => {
    if (pressedBackdrop && backdrop(event)) handleClose();
  });

  return {
    open,
    prepare,
    close: handleClose,
    disposeReader,
    get action() {
      return current?.action;
    },
    activeReading() {
      const entry = current;
      const receive = entry?.contentProof?.();
      if (receive)
        return {
          action: entry.action,
          receive(proof, signal) {
            if (current === entry && dialog.open) return receive(proof, signal);
          },
        };
    },
  };
}
