// Each destination keeps its existing data owner and administrative controls.
const bundledArtQuery = "";
const atlasGroups = [
  ["自我与内心", ["appearance", "mind", "subject", "mood", "dreams"]],
  ["经历与相处", ["activity", "diary", "memory", "people", "visits"]],
  ["意愿与作品", ["projects", "intents", "apps"]],
  [
    "角色管理",
    ["agents", "schedule", "permissions", "voices", "sessions", "transcripts"],
  ],
];
const atlasLabels = {
  ...pageLabels,
  appearance: "外在",
  subject: "主人格",
  agents: "角色设置",
  transcripts: "会话记录",
  projects: "项目与创作意愿",
};
function atlasLink(page, body, cls = "") {
  const query = new URLSearchParams({ view: page, agentId: roleId });
  return `<a class="${cls}" data-role-destination="${page}" href="/?${query}">${body}</a>`;
}
function renderAtlas() {
  const role = find("agents", roleId),
    root = $("#content");
  if (!role) {
    root.innerHTML =
      '<p class="card empty">还没有角色。可以从上方添加角色。</p>';
    return;
  }
  const h = homeData?.agents?.find((x) => x.agentId === role.id);
  const portrait = ["fish", "dragon", "cat"].includes(h?.portrait)
    ? `<img alt="" src="/role-art/${h.portrait}.webp${bundledArtQuery}">`
    : `<span class="atlas-monogram">${esc(avatarChar(role.name))}</span>`;
  const node = (page, sub) =>
    atlasLink(
      page,
      `<strong>${atlasLabels[page]}</strong><small>${sub}</small>`,
      "atlas-node",
    );
  root.innerHTML = `<section class="card atlas-spread hue-${homeHue(role)}" aria-label="${esc(role.name)}的角色图谱">
    <div class="atlas-map"><div class="atlas-flank">${node("appearance", "她的模样")}${node("mind", "自我描述")}${node("diary", "个人手记")}${node("memory", "原始经历")}</div>
      ${atlasLink("subject", portrait + `<strong>${esc(role.name)}</strong><span>走进主人格 →</span>`, "atlas-portrait")}
      <div class="atlas-flank">${node("mood", "此刻的感受")}${node("dreams", "认知与幻想")}${node("projects", "意愿与作品")}${node("people", "相处与印象")}</div></div>
    <div class="atlas-recent">${homeLatest(h)}${atlasLink("activity", "查看动态 →", "atlas-action")}${homePulse(h)}${homeMood(role, h)}</div></section>
    <section class="atlas-index"><h2>角色模块</h2><div>${atlasGroups.map(([name, pages]) => `<section><h3>${name}</h3>${pages.map((p) => atlasLink(p, atlasLabels[p] + '<span aria-hidden="true">↗</span>')).join("")}</section>`).join("")}</div></section>`;
  bindOperations(root);
}
