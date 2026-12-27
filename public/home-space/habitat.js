const communityNames = {
  commission: "委托",
  wallet: "个人钱包",
  transferred: "转账",
  requested: "待回应",
  fulfilled: "已完成",
  gathering: "邻里聚会",
  "care-circle": "共同照料",
  bench: "长椅",
  "display-shelf": "公共展架",
  table: "共用桌",
  memento: "纪念物",
  pending: "待回应",
  open: "征集中",
  active: "进行中",
  adopted: "已采纳",
  rejected: "未采纳",
  conflicted: "设施已变化",
  withdrawn: "已撤回",
  expired: "已到期",
  activity: "活动",
  used: "使用摆件",
  template: "造物做法",
  craft: "手作",
  "flower-stand": "木花架",
  game: "展厅玩法",
  solved: "通关",
  disabled: "暂停开放",
  enabled: "恢复开放",
  updated: "修订",
  exhibition: "展览",
  opened: "开放",
  ended: "结束",
  series: "系列",
  concluded: "圆满停办",
  revised: "更新",
  rose: "玫瑰",
  proposal: "提案",
  shelf: "展架投稿",
  submitted: "已上架",
  space: "场所",
  pavilion: "花亭",
  designed: "设计草稿",
  managed: "经营变更",
  tea: "花亭茶会",
  baked: "制成点心",
  tasted: "品尝点心",
  shared: "共享点心",
  tradition: "提议延续",
  materials: "材料",
  proposed: "提议建设",
  built: "建成",
  crafted: "制作",
  planted: "种植",
  watered: "浇水",
  grew: "生长",
  bloomed: "开花",
  harvested: "采收",
  displayed: "陈列",
  bud: "花苞",
  bloom: "盛放",
  item: "物品",
  created: "发起",
  invited: "邀请",
  joined: "加入",
  started: "开始",
  left: "离开",
  contributed: "参与协作",
  completed: "完成",
  voted: "投票",
  claimed: "开始使用",
  released: "结束使用",
  delivered: "已送达",
  offered: "提出赠送",
  accepted: "接受",
  declined: "婉拒",
  canceled: "已取消",
  cancelled: "已取消",
  "use-ended": "结束使用",
  placed: "放置",
  stored: "收起",
};

function communityName(key) {
  return Object.hasOwn(communityNames, key) ? communityNames[key] : key;
}

function creationDetail(state, placement) {
  if (state.displayed) return "已陈列";
  if (state.lifecycle === "planted") {
    return state.stage ? "已种植 · " + communityName(state.stage) : "已种植";
  }
  return placement === "public" ? "公开放置" : "已收起";
}

function societyItemLabel(item, work) {
  if (!item.work) return work?.label || communityName(item.kind);
  const credit = item.work.derivedFrom?.originalAuthorName;
  return (
    [
      item.work.name || work?.label || communityName(item.kind),
      item.work.creatorName,
      ...(item.work.interaction
        ? [
            item.work.description,
            item.work.interaction.label,
            ...(item.work.page
              ? [item.work.interaction.pages[item.work.page - 1]]
              : []),
          ]
        : []),
    ]
      .filter(Boolean)
      .join(" · ") +
    (credit
      ? "（灵感源自 " +
        credit +
        (item.work.derivedFrom.templateId ? " 的做法）" : " 的展品）")
      : "")
  );
}

function shelfModeName(mode) {
  return mode === "daily" ? "每日轮展" : "按投稿顺序";
}

function showCommunity(view, element, content) {
  const community = view.society;
  if (!community) return;
  const localIds = new Set(view.entities.map(({ id }) => id));
  const works = new Map(
    (view.creation?.items ?? []).map((item) => [item.id, item]),
  );
  const shared = community.items.filter(
    (item) =>
      item.placement === "public" &&
      item.placeId === view.place.id &&
      !localIds.has(item.id),
  );
  const sharedIds = new Set(shared.map(({ id }) => id));

  function section(title, rows) {
    if (!rows.length) return;
    const list = element("ul");
    for (const row of rows)
      list.append(typeof row === "string" ? element("li", row) : row);
    content.append(element("h4", title), list);
  }
  if (Number.isSafeInteger(community.personalCoins)) {
    content.append(
      element("h4", "个人钱包 · " + community.personalCoins + " 枚金币"),
    );
    const ledger = element("details");
    ledger.append(element("summary", "最近收支（最多五笔）"));
    const list = element("ul");
    for (const row of community.recentCoins ?? []) {
      const label =
        row.kind === "welcome"
          ? "初次领取"
          : (row.kind === "commission" ? "委托结算" : "转账") +
            " · " +
            row.peerName;
      list.append(
        element(
          "li",
          label +
            " · " +
            (row.delta > 0 ? "+" : "") +
            row.delta +
            " 枚 · 余额 " +
            row.balance,
        ),
      );
    }
    ledger.append(list);
    content.append(ledger);
  }
  section(
    "同在这里的居民",
    view.residents.map((peer) => peer.name),
  );
  section(
    "展厅玩法",
    (community.games ?? []).map(
      (g) =>
        g.title +
        " · " +
        (g.status === "disabled"
          ? "暂停开放"
          : g.progress.state === "solved"
            ? "已通关"
            : "已解 " + g.progress.solved + " / " + g.puzzleCount),
    ),
  );
  section(
    "我的委托",
    (community.commissions ?? []).map((c) =>
      [
        c.title,
        (c.role === "maker" ? "受托于" : "托给") + c.peerName,
        { accepted: "已约定", delivered: "待收货", declined: "已婉拒" }[
          c.status
        ] ?? communityName(c.status),
        {
          none: "邻里互助",
          coins: c.price + " 枚个人金币",
          item: "交换物品",
          materials: "交换材料",
        }[c.exchange],
      ].join(" · "),
    ),
  );
  const exhibitions = community.exhibitions ?? [];
  const slotTime = (ms) =>
    "第 " +
    (Math.floor(ms / 86400000) + 1) +
    " 日 " +
    new Date(ms % 86400000).toISOString().slice(11, 16);
  for (const [title, phases] of [
    ["筹备中的展览", ["preparing", "arranged"]],
    ["正在展出", ["open"]],
    ["往届展览", ["ended", "canceled"]],
  ]) {
    section(
      title,
      exhibitions
        .filter((show) => phases.includes(show.phase))
        .map((show) => {
          const labels = [
            show.series
              ? show.series.name +
                " · 第 " +
                show.edition +
                " 届 · " +
                show.theme
              : show.theme,
          ];
          if (show.series?.editionCount)
            labels.push(
              show.series.status === "concluded"
                ? "已归档"
                : "已办 " +
                    show.series.editionCount +
                    " 届" +
                    (show.series.conventionCount
                      ? " · 含 " + show.series.conventionCount + " 条约定"
                      : ""),
            );
          if (show.statusLabel && !show.pending) labels.push(show.statusLabel);
          if (show.expiredAtMs !== undefined)
            labels.push("邀请已过期 · 可另约");
          if (show.renewedFrom) labels.push("重新邀约");
          if (show.pending)
            labels.push(
              (show.pending.mine ? "等待回应" : "待商量") +
                " · 世界钟 " +
                slotTime(show.pending.fromMs),
            );
          if (show.confirmed && show.pending)
            labels.push("原定 " + slotTime(show.confirmed.fromMs));
          if (show.canRespondTransfer) labels.push("待答复交接");
          if (show.invited && !show.pending) labels.push("受邀");
          if (show.owner) labels.push("负责人");
          if (show.phase === "arranged" && !show.statusLabel)
            labels.push("已布展");
          if (show.phase === "canceled" && show.expiredAtMs === undefined)
            labels.push("已取消");
          const row = element("li");
          const exhibited = show.phase === "open" || show.phase === "ended";
          const slots = (show.vacantSlots ?? []).map((slot) => ({
            slot,
            vacant: true,
          }));
          for (const entry of show.entries) {
            if (entry.mine && entry.available === undefined)
              labels.push("我的投稿");
            else if (!exhibited || entry.slot || entry.legacyVisible)
              slots.push(entry);
          }
          for (const entry of slots.sort(
            (a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity),
          )) {
            if (entry.vacant) {
              const gap = element("span", "此处暂空 · 展品已收起");
              gap.style.opacity = "0.65";
              row.append(element("br"), gap);
              continue;
            }
            if (exhibited) {
              if (!entry.available) continue;
              row.append(
                element("br"),
                entry.restricted
                  ? "仅限书房查看"
                  : entry.atVenue
                    ? "到场可见"
                    : [
                        entry.title ?? communityName(entry.kind),
                        entry.authorName,
                      ]
                        .filter(Boolean)
                        .join(" · ") +
                      (entry.derivedFrom?.originalAuthorName
                        ? "（灵感源自 " +
                          entry.derivedFrom.originalAuthorName +
                          " 的展品）"
                        : ""),
              );
              continue;
            }
            if (entry.available === false) labels.push("来源已变化");
            else if (entry.restricted) labels.push("仅限书房查看");
            else if (entry.atVenue) labels.push("到场可见");
            else
              labels.push(
                (entry.mine ? "我的投稿 · " : "") +
                  (entry.title ?? communityName(entry.kind)),
              );
          }
          if (show.opening)
            labels.push(
              "开幕活动 " +
                show.opening.joined +
                "/" +
                show.opening.capacity +
                " 人",
            );
          row.prepend(labels.join(" · "));
          return row;
        }),
    );
  }
  section(
    "场内活动",
    community.activities.map(
      (activity) =>
        communityName(activity.kind) +
        " · " +
        communityName(activity.status) +
        " · " +
        activity.occupied +
        "/" +
        activity.capacity +
        " 人" +
        (activity.joined ? " · 已参加" : ""),
    ),
  );
  section(
    "收到的活动邀请",
    community.invitations.map(
      (entry) =>
        communityName(entry.kind) +
        " · " +
        (entry.full ? "暂时满员" : entry.canAccept ? "待回应" : "到场后可接受"),
    ),
  );
  section(
    "收到的礼物",
    community.gifts
      .filter((gift) => !gift.outgoing)
      .map(
        (gift) =>
          (gift.label || communityName(gift.kind)) +
          " · " +
          (gift.status === "pending" && !gift.canAccept
            ? "暂不可接受，可婉拒"
            : communityName(gift.status)),
      ),
  );
  section(
    "拥有的物品",
    community.items
      .filter(
        (item) =>
          item.owned && !localIds.has(item.id) && !sharedIds.has(item.id),
      )
      .map((item) => {
        const work = works.get(item.id);
        const label = societyItemLabel(item, work);
        const detail = item.loaned
          ? item.kind === "flower-stand"
            ? "野花展借用中"
            : "园桌借用中"
          : item.reserved
            ? "赠送中"
            : work
              ? creationDetail(work.state, item.placement)
              : item.placement === "public"
                ? "公开放置"
                : "已收起";
        return label + " · " + detail;
      }),
  );
  section(
    "共用物品",
    shared.map((item) => {
      if (item.id === community.shelf?.id)
        return (
          community.shelf.name +
          " · 公共展架 · " +
          shelfModeName(community.shelf.rule.shelfMode)
        );
      const work = works.get(item.id);
      const label = societyItemLabel(item, work);
      const detail =
        item.useLimit > 0
          ? "使用中 " + item.occupied + "/" + item.useLimit
          : "公开放置";
      return label + " · " + detail;
    }),
  );
  section(
    "社区提案",
    community.proposals.map(
      (proposal) =>
        (proposal.shelfMode
          ? "展架首展 · " +
            shelfModeName(proposal.shelfMode) +
            " · " +
            proposal.proposerName +
            "提议 · " +
            proposal.reason
          : "设施使用名额 " + proposal.useLimit) +
        " · " +
        communityName(proposal.status) +
        " · " +
        proposal.yes +
        " 票赞成、" +
        proposal.no +
        " 票反对",
    ),
  );
  const scenes = view.creation?.scenes;
  section(
    "花亭设计",
    (scenes?.pavilionPlans?.drafts ?? []).map((d) =>
      [
        d.name,
        d.purpose,
        d.reviewOnly
          ? "待主人审阅"
          : "样板 " + d.templateRevision + " · 提案需一份枝条",
      ].join(" · "),
    ),
  );
  const pavilion = scenes?.pavilion;
  if (pavilion)
    section("花亭经营", [
      [
        pavilion.design.purpose,
        pavilion.open ? "交流会开放" : "交流会停办",
        pavilion.options.includes("take")
          ? "可接手"
          : pavilion.options.includes("release")
            ? "本人负责"
            : "有人照料",
        "建成记录 #" + pavilion.builtSeq,
      ].join(" · "),
    ]);
  if (view.pastryDonation) {
    const { shortfall } = view.pastryDonation;
    section("花亭点心", [
      "三份共享草莓可做三份点心 · 保留一个世界日",
      shortfall ? "还差 " + shortfall + " 份草莓" : "共享草莓足够",
    ]);
  }
  if (scenes?.tea) {
    const { stock, lost } = scenes.tea;
    section("花亭茶会", [
      ...stock.map(
        (item) =>
          item.snack +
          " · 剩 " +
          item.remaining +
          " 份（含预留 " +
          item.reserved +
          " 份） · 已品尝 " +
          item.consumed +
          " 份",
      ),
      ...(!stock.length ? ["目前没有可用点心"] : []),
      ...(lost ? ["累计过期 " + lost + " 份"] : []),
    ]);
  }
  section(
    "场所建设提案",
    (view.creation?.scenes?.proposals ?? []).map(
      (proposal) =>
        proposal.label +
        (proposal.design
          ? " · " + proposal.design.purpose + " · 枝条 1 份"
          : "") +
        " · " +
        communityName(proposal.status) +
        (proposal.ownVote === "yes"
          ? " · 本人已赞成"
          : proposal.ownVote === "no"
            ? " · 本人已反对"
            : ""),
    ),
  );
  section(
    "近期共同事实",
    community.history.map((event) => {
      const [, subject, verb] = event.type.split(".");
      const relation =
        event.relation === "participant" ? "本人参与" : "当地公开";
      return (
        "#" +
        event.seq +
        " " +
        communityName(subject) +
        " · " +
        (subject === "series" && verb === "revised"
          ? "更新约定"
          : subject === "materials" && verb === "claimed"
            ? "领取"
            : communityName(verb)) +
        "（" +
        relation +
        "）"
      );
    }),
  );
}

// Web and desktop use the same renderer for a resident's actual world position.
export function openHabitat(root, { residents, read, current, visit }) {
  const doc = root.ownerDocument;
  function element(tag, text) {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const select = element("select");
  select.setAttribute("aria-label", "观察哪位居民所在的地点");
  const refresh = element("button", "刷新");
  refresh.type = "button";
  const controls = element("div");
  controls.className = "habitat-controls";
  const content = element("div");
  content.setAttribute("aria-live", "polite");
  root.replaceChildren(controls, content);
  for (const resident of residents) {
    const option = element("option", resident.name);
    option.value = resident.id;
    select.append(option);
  }
  if (!residents.length) {
    content.textContent = "当前没有已绑定化身的居民。";
    return () => {};
  }
  controls.append(select, refresh);
  let generation = 0;
  let active = true;
  const itemPages = [undefined];
  let shown;
  async function draw() {
    const ticket = ++generation,
      resident = select.value,
      after = itemPages.at(-1);
    const drawing = () =>
      active && current() && generation === ticket && select.value === resident;
    content.textContent = "正在读取所在地…";
    try {
      let result = await read(resident, after);
      if (!drawing()) return;
      if (
        after &&
        result?.available &&
        (shown?.resident !== resident ||
          shown.worldId !== result.view.worldId ||
          shown.placeId !== result.view.place.id)
      ) {
        itemPages.length = 1;
        result = await read(resident);
        if (!drawing()) return;
      }
      if (!result?.available) {
        content.textContent = "这位居民的世界当前不可用。";
        return;
      }
      const { view } = result;
      shown = { resident, worldId: view.worldId, placeId: view.place.id };
      content.replaceChildren(element("h3", view.place.label || view.place.id));
      const exits = view.exits.map((item) => item.label || item.id);
      if (exits.length)
        content.append(element("p", "相邻地点 · " + exits.join("、")));
      const list = element("ul");
      for (const item of [...view.entities, ...(view.services || [])]) {
        const piece = view.society?.items?.find(
          (i) => i.id === item.id && i.work?.interaction,
        );
        const label = piece ? societyItemLabel(piece) : item.label || item.id;
        const row = element("li");
        row.dataset.entityId = item.id;
        const stage = item.state?.stageLabel || item.state?.stage;
        const detail =
          item.kind === "created-item"
            ? creationDetail(item.state, "public")
            : stage && communityName(stage);
        row.textContent = detail ? label + " · " + detail : label;
        list.append(row);
      }
      content.append(
        list.childElementCount ? list : element("p", "这里暂时没有可见物件。"),
      );
      showCommunity(view, element, content);
      const nextAfter = view.society?.itemPage?.nextAfter;
      if (itemPages.length > 1 || nextAfter) {
        const pages = element("div");
        pages.className = "habitat-controls";
        const previous = element("button", "上一页物品");
        previous.type = "button";
        previous.disabled = itemPages.length === 1;
        previous.onclick = () => {
          itemPages.pop();
          void draw();
        };
        const next = element("button", "下一页物品");
        next.type = "button";
        next.disabled = !nextAfter;
        next.onclick = () => {
          itemPages.push(nextAfter);
          void draw();
        };
        pages.append(previous, next);
        content.append(pages);
      }
      if (visit) {
        const open = element("button", "打开所在场景");
        open.type = "button";
        open.onclick = () =>
          visit(view.place.id, view.place.ownerAgentId || resident);
        if (
          ["garden", "living", "hall"].includes(view.place.id) ||
          view.place.id.startsWith("room:")
        )
          content.append(open);
      }
    } catch {
      if (drawing()) content.textContent = "读取失败，请刷新重试。";
    }
  }
  select.onchange = () => {
    itemPages.length = 1;
    void draw();
  };
  refresh.onclick = draw;
  void draw();
  return () => {
    active = false;
    content.replaceChildren();
  };
}
