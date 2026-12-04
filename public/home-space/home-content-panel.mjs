import { element as el } from "./dom.mjs";
import { createRoomContentLease } from "./home-api-lease.mjs";
import { renderGiftShelf } from "./interiors.mjs";

function button(text, fn) {
  const n = el("button", "", text);
  n.type = "button";
  n.onclick = fn;
  return n;
}

export function mountHomeContent(
  root,
  {
    action,
    active,
    api,
    identityGeneration,
    invalidateIdentity,
    poll,
    route,
    scrollContainer,
    setContentProof,
    signal,
    toast,
    viewRevision,
  },
) {
  const owner = route.agentId;
  const lease = createRoomContentLease(expireContent);
  let contentRevision;
  let contentTicket = 0;

  function resetContent() {
    lease.reset();
    contentRevision = undefined;
    contentTicket++;
    poll()?.forget();
  }

  function expireContent() {
    resetContent();
    root.removeAttribute("aria-busy");
    root.replaceChildren(
      el(
        "p",
        "",
        action === "gifts"
          ? "展示验证已到期，连接恢复后重新读取。"
          : "内容验证已到期，已隐藏旧正文；连接恢复后重新读取。",
      ),
    );
  }

  function renderContentCard(item, proof, value) {
    const card = el("section", "home-text-card");
    card.dataset.slot = item.slot;
    card.dataset.revision = String(item.itemRevision);
    card.dataset.proof = proof;
    card.append(
      el(
        "h3",
        "",
        item.visible
          ? item.title
          : item.slot === "tagline"
            ? "门牌短语"
            : item.slot === "intro"
              ? "介绍卡"
              : `作品 ${item.slot.slice(5)}`,
      ),
    );
    card.append(
      el(
        "p",
        "home-text",
        item.visible
          ? item.body
          : item.state === "hidden"
            ? "内容已被管理员隐藏。"
            : item.state === "retracted"
              ? "主人格已撤回此内容。"
              : "尚未展示文字。",
      ),
    );
    const management = el("details", "item-management");
    if (item.source)
      management.append(
        el(
          "p",
          "display-note",
          `来源：项目原稿 ${item.source.id} · 固定版本 ${item.source.revision}`,
        ),
      );
    management.append(
      el("summary", "", "管理这张纸"),
      el("small", "", `条目版本 ${item.itemRevision}`),
    );
    if (item.state === "published" || item.state === "hidden")
      management.append(
        button(
          item.state === "hidden" ? "解除隐藏限制（不恢复正文）" : "隐藏此内容",
          async () => {
            if (
              !confirm(
                item.state === "hidden"
                  ? "解除后仍为空白，需要主人格重新选择发布，继续吗？"
                  : "隐藏会清除当前展示正文，并阻止普通重发，继续吗？",
              )
            )
              return;
            redactContentCard(card);
            contentRevision = undefined;
            contentTicket++;
            try {
              await api(
                "/api/home/moderate?" +
                  new URLSearchParams({ agentId: value.ownerAgentId }),
                {
                  identityGeneration: value.identityGeneration,
                  slot: item.slot,
                  expectedItemRevision: item.itemRevision,
                  requestId: crypto.randomUUID(),
                  action: item.state === "hidden" ? "release" : "hide",
                },
                undefined,
                signal,
              );
            } catch (e) {
              if (active()) toast(e.message);
            }
            if (active()) requestContent();
          },
        ),
      );
    card.append(management);
    return card;
  }

  function redactContentCard(card) {
    const details = card.querySelector("details");
    if (!details) return;
    card.dataset.expanded = String(details.open);
    card.style.minHeight = card.offsetHeight + "px";
    card.replaceChildren(el("p", "", "正在确认这张纸的当前版本…"));
  }

  function reconcileContent(root, value) {
    const bounds = scrollContainer.getBoundingClientRect();
    const visible = [...root.querySelectorAll(".home-text-card")].filter(
      (card) => {
        const box = card.getBoundingClientRect();
        return box.top < bounds.bottom && box.bottom > bounds.top;
      },
    );
    const anchor =
      visible.find((card) => card.contains(document.activeElement)) ||
      visible.find((card) => card.querySelector(".home-text")?.scrollTop > 0) ||
      (scrollContainer.scrollTop > 0 && visible[0]);
    const anchorTop = anchor && anchor.getBoundingClientRect().top;
    const cards = new Map();
    let notice;
    for (const child of root.children) {
      if (child.dataset.slot) cards.set(child.dataset.slot, child);
      else if (child.classList.contains("display-note")) notice = child;
    }
    for (const child of [...root.children])
      if (!child.dataset.slot && child !== notice) child.remove();
    if (value.publishing) {
      notice?.remove();
      notice = undefined;
    } else if (!notice) {
      notice = el("p", "display-note", "这里暂时安静，等主人放上新的文字。");
      root.prepend(notice);
    }
    const versions = new Map(
      value.slots.map(({ slot, revision }) => [slot, revision]),
    );
    let cursor =
      notice?.nextElementSibling ?? root.querySelector(".home-text-card");
    for (const item of value.items) {
      const previous = cards.get(item.slot);
      cards.delete(item.slot);
      const proof = versions.get(item.slot);
      if (
        previous &&
        previous.dataset.proof === proof &&
        !Object.hasOwn(previous.dataset, "expanded")
      ) {
        cursor = previous.nextElementSibling;
        continue;
      }
      const card = renderContentCard(item, proof, value);
      if (previous) {
        card.querySelector("details").open =
          previous.querySelector("details")?.open ??
          previous.dataset.expanded === "true";
        previous.replaceWith(card);
      } else root.insertBefore(card, cursor);
      cursor = card.nextElementSibling;
    }
    for (const card of cards.values()) card.remove();
    if (anchor?.isConnected)
      scrollContainer.scrollTop +=
        anchor.getBoundingClientRect().top - anchorTop;
  }

  function contentBelongs(value) {
    return (
      value.ownerAgentId === owner &&
      value.reader === action &&
      value.identityGeneration === identityGeneration
    );
  }

  async function loadContent(readSignal = signal) {
    const request = ++contentTicket;
    const page = viewRevision();
    const value = await api(
      "/api/home/content?" +
        new URLSearchParams({ agentId: owner, reader: action }),
      undefined,
      undefined,
      readSignal,
    );
    if (
      request !== contentTicket ||
      page !== viewRevision() ||
      readSignal.aborted ||
      !active()
    )
      return;
    if (!contentBelongs(value)) {
      invalidateIdentity();
      return;
    }

    if (action === "gifts") renderGiftShelf(root, value.giftShelf);
    else reconcileContent(root, value);
    root.removeAttribute("aria-busy");
    contentRevision = value.revision;
    lease.renew();
  }

  function requestContent() {
    void loadContent().catch((error) => {
      if (active()) {
        root.removeAttribute("aria-busy");
        poll()?.failed(error, requestContent);
      }
    });
  }

  async function receiveContent(proof, pollSignal) {
    if (!contentBelongs(proof)) return;
    const cards = [...root.querySelectorAll(".home-text-card")];
    const versions = new Map(
      proof.slots.map(({ slot, revision }) => [slot, revision]),
    );
    const matches = ({ dataset }) =>
      !Object.hasOwn(dataset, "expanded") &&
      versions.get(dataset.slot) === dataset.proof;
    if (
      proof.revision === contentRevision &&
      cards.length === versions.size &&
      cards.every(matches)
    ) {
      lease.renew();
      return;
    }
    for (const card of cards) if (!matches(card)) redactContentCard(card);
    if (action === "gifts") root.replaceChildren();
    await loadContent(
      pollSignal ? AbortSignal.any([signal, pollSignal]) : signal,
    );
  }

  setContentProof(() => {
    const expected = contentTicket;
    return (proof, pollSignal) => {
      if (expected === contentTicket) return receiveContent(proof, pollSignal);
    };
  });
  root.setAttribute("aria-busy", "true");
  root.append(
    el("p", "", action === "gifts" ? "正在查看展示架…" : "正在读取已发布文字…"),
  );
  requestContent();
  return resetContent;
}
