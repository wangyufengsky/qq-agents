let projectAgentId = null;
let projectSelection = null;
let projectFilters = { kind: "all", status: "all", query: "" };
let projectRequest = 0;
const projectDraftRequests = new WeakMap();
const projectStateLabels = {
  active: "进行中",
  paused: "暂停",
  done: "已完成",
  dropped: "已结束",
};
const creativeIntentionLabels = {
  idea: "待开展",
  active: "进行中",
  paused: "已搁置",
  abandoned: "已放弃",
  completed: "已完成",
};
const projectDate = (at) => new Date(at).toLocaleString("zh-CN");
const projectActor = (id) =>
  id === "agent" ? "角色" : id === "administrator" ? "管理员" : id;

function openProject(agentId, id) {
  document.querySelectorAll("dialog.document-reader").forEach((d) => d.close());
  roleId = agentId;
  projectSelection = { agentId, id };
  tab = "projects";
  render();
}
function projectFileButtons(files) {
  return (
    files
      .map(
        (f) =>
          `<div class="project-file"><span>${esc(f.name)}</span>${f.unavailable ? '<span class="hint">文件暂不可用</span>' : `<button type="button" data-project-file="${esc(f.fileId)}" ${f.readable ? "" : "hidden"}>在线阅读</button><button type="button" class="ghost" data-project-download="${esc(f.fileId)}">下载</button>`}</div>`,
      )
      .join("") || '<p class="hint">尚未关联文件。</p>'
  );
}
function bindProjectFiles(root, agentId, files) {
  root
    .querySelectorAll("[data-project-file]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          action(() => openDocument(agentId, b.dataset.projectFile))),
    );
  root
    .querySelectorAll("[data-project-download]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          action(() =>
            downloadDocument(
              agentId,
              b.dataset.projectDownload,
              files.find((f) => f.fileId === b.dataset.projectDownload).name,
            ),
          )),
    );
}
function creativeIntentionsMarkup(page, offset) {
  if (!page) return '<p class="hint">暂时无法读取创作意愿。</p>';
  return `<div class="project-grid">${
    page.items
      .map(
        ({ title, why, status, project, projectId, sharedActivity }) =>
          `<article class="project-card"><div class="project-head"><h4>${esc(title)}</h4>${tag(creativeIntentionLabels[status])}</div><p class="project-clamp" title="${esc(why)}">${esc(why)}</p>${project ? `<p class="project-clamp" title="${esc(project.title)}">个人项目：${esc(project.title)}</p>${project.latest ? `<p class="project-clamp" title="${esc(project.latest)}">最近进展：${esc(project.latest)}</p>` : ""}${project.next ? `<p class="project-clamp" title="${esc(project.next)}">下一步：${esc(project.next)}</p>` : ""}<button type="button" data-project-open="${esc(project.id)}">${project.fileCount ? "打开项目与作品" : "打开个人项目"}</button>` : sharedActivity ? `<p class="hint">已转为共同活动</p><button type="button" data-project-open="${esc(projectId)}">打开共同活动</button>` : '<p class="hint">尚未关联个人项目。</p>'}</article>`,
      )
      .join("") || '<p class="hint">还没有记录创作意愿。</p>'
  }</div>${offset || page.nextOffset !== null ? `<div class="toolbar"><span>${page.total} 条意愿</span><button type="button" data-intention-prev ${offset ? "" : "disabled"}>上一页意愿</button><button type="button" data-intention-next ${page.nextOffset === null ? "disabled" : ""}>下一页意愿</button></div>` : ""}`;
}
async function renderProjects(offset, intentionsOffset) {
  const saved = globalThis.history?.state?.projectsList;
  if (offset === undefined) {
    const previous = saved?.agentId === projectAgentId ? saved : null;
    offset = previous?.offset || 0;
    intentionsOffset = previous?.intentionsOffset || 0;
    projectFilters = previous?.filters || {
      kind: "all",
      status: "all",
      query: "",
    };
  }
  const agentId = projectAgentId,
    ticket = ++projectRequest;
  const active = () =>
    tab === "projects" &&
    projectAgentId === agentId &&
    projectRequest === ticket;
  const root = $("#content");
  if (!agentId) {
    root.innerHTML = '<section class="card">请先添加角色。</section>';
    return;
  }
  root.innerHTML = '<section class="card">正在读取项目…</section>';
  if (projectSelection?.agentId === agentId) {
    root.innerHTML =
      '<section class="card"><button type="button" data-project-cancel>返回项目列表</button><p>正在读取项目…</p></section>';
    root.querySelector("[data-project-cancel]").onclick = () => {
      projectSelection = null;
      action(() => renderProjects());
    };
    await action(async () => {
      const data = await api(
        "/api/project/files?" +
          new URLSearchParams({ agentId, id: projectSelection.id }),
      );
      if (active()) await showProjectDetail(root, agentId, data, active);
    });
    return;
  }
  await action(async () => {
    const [data, intentions] = await Promise.all([
      api(
        "/api/projects?" +
          new URLSearchParams({ agentId, ...projectFilters, offset }),
      ),
      api(
        "/api/projects/creative-intentions?" +
          new URLSearchParams({ agentId, offset: intentionsOffset }),
      ).catch(() => null),
    ]);
    if (!active()) return;
    if (globalThis.history)
      history.replaceState(
        {
          ...history.state,
          projectsList: {
            agentId,
            offset,
            intentionsOffset,
            filters: projectFilters,
          },
        },
        "",
      );
    root.innerHTML = `<section class="card"><div class="project-head"><h2>项目与活动</h2><span class="hint">个人项目 ${data.counts.personal} · 共同活动 ${data.counts.shared}</span></div><section class="project-intentions" aria-labelledby="creative-intentions-title"><h3 id="creative-intentions-title">创作意愿</h3>${creativeIntentionsMarkup(intentions, intentionsOffset)}</section><form id="project-filter" class="toolbar">${select(
      "kind",
      "类型",
      projectFilters.kind,
      [
        ["all", "全部"],
        ["shared", "共同活动"],
        ["personal", "个人项目"],
      ],
    )}${select("status", "状态", projectFilters.status, [["all", "全部"], ...Object.entries(projectStateLabels)])}<label>查找项目<input name="query" maxlength="100" value="${esc(projectFilters.query)}" placeholder="标题或目标"></label><button>筛选</button></form><div class="project-grid">${data.items.map((p) => `<article class="project-card"><div class="project-head"><h3 title="${esc(p.title)}">${esc(p.title)}</h3>${tag(projectStateLabels[p.status])}</div><p class="hint">${p.activity ? "共同活动" : "个人项目"} · ${esc(projectDate(p.updatedAt))}</p><p class="project-clamp" title="${esc(p.why)}">${esc(p.why)}</p>${p.latest ? `<p class="project-clamp">最近：${esc(p.latest)}</p>` : ""}${p.activity ? `<p>轮到 ${esc(projectActor(p.activity.turn))} · 待决定 ${p.activity.pending.length} 项</p>` : ""}<p class="hint">${p.fileCount} 个关联文件</p><button type="button" data-project-open="${esc(p.id)}">打开项目</button></article>`).join("") || '<p class="hint">没有符合条件的项目。角色通过 project 工具记录持续推进的事情。</p>'}</div><div class="toolbar"><span>${data.total} 个项目</span><button type="button" data-project-prev ${offset ? "" : "disabled"}>上一页</button><button type="button" data-project-next ${data.nextOffset === null ? "disabled" : ""}>下一页</button></div></section>`;
    root.querySelector("#project-filter").onsubmit = (e) => {
      e.preventDefault();
      projectFilters = Object.fromEntries(new FormData(e.target));
      action(() => renderProjects(0, intentionsOffset));
    };
    root
      .querySelectorAll("[data-project-open]")
      .forEach(
        (b) => (b.onclick = () => openProject(agentId, b.dataset.projectOpen)),
      );
    root.querySelector("[data-project-prev]").onclick = () =>
      action(() => renderProjects(Math.max(0, offset - 20), intentionsOffset));
    root.querySelector("[data-project-next]").onclick = () =>
      action(() => renderProjects(data.nextOffset, intentionsOffset));
    if (intentions && (intentionsOffset || intentions.nextOffset !== null)) {
      root.querySelector("[data-intention-prev]").onclick = () =>
        action(() => renderProjects(offset, Math.max(0, intentionsOffset - 8)));
      root.querySelector("[data-intention-next]").onclick = () =>
        action(() => renderProjects(offset, intentions.nextOffset));
    }
  });
}
async function showProjectDetail(
  root,
  agentId,
  { project: p, files, currentDraft },
  active,
) {
  root.innerHTML = `<div class="toolbar"><button type="button" data-project-back>所有项目</button><button type="button" data-project-refresh>刷新</button></div><section class="card"><div class="project-head"><h2>${esc(p.title)}</h2>${tag(projectStateLabels[p.status])}</div><p>${esc(p.why)}</p><p class="hint">${p.activity ? "共同活动" : "个人项目"} · 修订 ${p.revision} · ${esc(projectDate(p.updatedAt))}</p>${p.activity ? `<p>参与者：${p.activity.participants.map((id) => esc(projectActor(id))).join("、")} · 轮到 ${esc(projectActor(p.activity.turn))}</p><p class="hint">${p.activity.mode === "console" ? "管理台共同活动" : esc(conversationLabel(p.activity.conversation))}</p>` : ""}<p>下一步：${esc(p.next || "尚未记录")}</p>${p.blocker ? `<p>卡点：${esc(p.blocker)}</p>` : ""}${p.outcome ? `<p>结果：${esc(p.outcome)}</p>` : ""}<div id="project-participation"></div></section><div class="project-columns"><section class="card"><h2>${p.activity ? "活动原稿与版本" : "作品与文件"}</h2>${p.activity ? '<div id="project-draft">正在读取…</div>' : `<div id="project-current-work"></div>${projectFileButtons(files)}`}${!p.activity && files.filter((f) => f.readable).length > 1 ? '<div id="project-compare"></div>' : ""}</section><section class="card"><h2>进展时间线</h2>${
    p.steps
      .map(
        (s) =>
          `<article class="project-step"><p class="hint">${esc(projectDate(s.at))}</p><p>${esc(s.did)}</p>${(
            s.files || []
          )
            .map((id) => {
              const f = files.find((f) => f.fileId === id);
              return f?.readable
                ? `<button type="button" data-project-file="${esc(id)}">${esc(f.name)}</button>`
                : "";
            })
            .join("")}</article>`,
      )
      .join("") || '<p class="hint">尚无进展记录。</p>'
  }<p class="hint">最近 ${p.steps.length} 步${p.activity ? "；活动完整版本见左侧历史。" : "；文件保持原始内容，不按名称推断版本。"}</p>${p.activity ? `<h3>待决定事项</h3>${p.activity.pending.map((x) => `<p>${esc(x.question)}</p><p class="hint">${x.options.map(esc).join(" / ")}</p>`).join("") || '<p class="hint">暂无。</p>'}` : ""}</section></div>${p.activity && files.length ? `<section class="card"><h2>关联文件</h2>${projectFileButtons(files)}</section>` : ""}`;
  root.querySelector("[data-project-back]").onclick = () => {
    projectSelection = null;
    action(() => renderProjects());
  };
  root.querySelector("[data-project-refresh]").onclick = () =>
    action(() => renderProjects());
  if (!p.activity && p.status === "active" && p.revision) {
    const preview = document.createElement("section");
    preview.className = "card project-stage";
    preview.hidden = true;
    const card = document.createElement("section");
    const panel = document.createElement("div");
    const groupGrants = document.createElement("div");
    card.className = "card";
    card.append(panel, groupGrants);
    root.querySelector(".project-columns").before(preview, card);
    void loadProjectWork(panel, agentId, p.id, active, preview, groupGrants);
  }
  bindProjectFiles(root, agentId, files);
  bindProjectParticipation(
    root.querySelector("#project-participation"),
    agentId,
    p,
    files,
    active,
  );
  const currentWork =
    !p.activity &&
    (currentDraft ?? (!p.draftFileId && files.find((f) => f.readable)));
  if (!p.activity && p.draftFileId && !currentDraft) {
    root.querySelector("#project-current-work").textContent =
      "当前原稿暂不可读";
  } else if (currentWork) {
    try {
      const text = await api(
        "/api/files/read?" +
          new URLSearchParams({ agentId, fileId: currentWork.fileId }),
      );
      if (!active()) return;
      const preview = root.querySelector("#project-current-work");
      preview.innerHTML = `<h3 class="project-clamp" title="${esc(currentWork.name)}">${currentDraft ? "当前原稿" : "最近关联"}：${esc(currentWork.name)}${currentDraft ? ` · 修订 ${currentDraft.version}` : ""}</h3>${currentDraft ? '<button type="button" data-project-current-draft>在线阅读当前原稿</button>' : ""}<article class="document-content">${text.format === "markdown" ? documentMarkdown(text.text, text) : `<pre>${esc(text.text)}</pre>`}</article>${text.nextOffset !== null ? '<p class="hint">此处显示开头，点击在线阅读查看全文。</p>' : ""}`;
      if (currentDraft)
        preview.querySelector("[data-project-current-draft]").onclick = () =>
          action(() => openDocument(agentId, currentDraft.fileId));
    } catch {
      if (active())
        root.querySelector("#project-current-work").textContent = currentDraft
          ? "当前原稿暂不可读"
          : "暂时无法预览，请打开作品查看详情。";
    }
  }
  if (!active()) return;
  if (p.activity)
    await loadProjectDraft(
      root.querySelector("#project-draft"),
      agentId,
      p,
      active,
    );
  else if (files.filter((f) => f.readable).length > 1)
    bindProjectComparison(
      root.querySelector("#project-compare"),
      agentId,
      p.id,
      files.filter((f) => f.readable).map((f) => ["file:" + f.fileId, f.name]),
    );
}

const projectWorkRequests = new WeakMap();
const projectWorkSources = {
  console: "管理台",
  private: "主人私聊",
  subject: "空闲推进",
  world: "世界对话",
  group: "获准群聊",
};

async function showProjectWorkPreview(preview, target, work, active) {
  if (!preview) return;
  const key = JSON.stringify([work?.workId, work?.artifacts]);
  if (preview.dataset.snapshot === key) return;
  preview.dataset.snapshot = key;
  preview.replaceChildren();
  preview.hidden = !work?.artifacts?.length;
  if (preview.hidden) return;
  const scope = { ...target, workId: work.workId };
  const current = () => active() && preview.dataset.snapshot === key;
  preview.innerHTML = `<div class="project-head"><h2>作品</h2><div class="toolbar"><a data-preview-open class="project-preview-link" target="_blank" rel="noopener noreferrer" hidden>新窗口打开</a><button type="button" data-preview-zip>打包下载（ZIP）</button></div></div><div class="toolbar" data-preview-tabs aria-label="选择作品"></div><div data-preview-body></div>`;
  preview.querySelector("[data-preview-zip]").onclick = () =>
    action(() =>
      downloadAuthenticatedFile(
        "/api/project/work/zip?" + new URLSearchParams(scope),
        "project-work.zip",
      ),
    );
  const body = preview.querySelector("[data-preview-body]");
  const open = preview.querySelector("[data-preview-open]");
  try {
    const { files } = await api("/api/project/work/preview", scope);
    if (!current()) return;
    if (!files.length) {
      body.className = "hint";
      body.textContent = "本轮作品可以打包下载。";
      return;
    }
    const tabs = preview.querySelector("[data-preview-tabs]");
    let selected;
    const choose = async (file) => {
      selected = file;
      for (const item of tabs.children)
        item.setAttribute(
          "aria-pressed",
          String(item.dataset.path === file.relativePath),
        );
      open.href = file.url;
      open.hidden = false;
      body.replaceChildren();
      if (file.textUrl) {
        const article = document.createElement("article");
        article.className = "document-content";
        const more = document.createElement("button");
        more.type = "button";
        more.textContent = "继续阅读";
        const load = async (offset) => {
          more.disabled = true;
          try {
            const response = await api(
              file.textUrl + "?" + new URLSearchParams({ offset }),
            );
            if (!current() || selected !== file) return;
            const parsed = new DOMParser().parseFromString(
              documentMarkdown(response.text, response),
              "text/html",
            );
            article.append(...parsed.body.childNodes);
            more.hidden = response.nextOffset === null;
            more.onclick = () => action(() => load(response.nextOffset));
          } finally {
            more.disabled = false;
          }
        };
        body.append(article, more);
        await load(0);
        return;
      }
      const frame = document.createElement("iframe");
      frame.title = file.relativePath;
      frame.src = file.url;
      body.append(frame);
    };
    if (files.length > 1)
      for (const file of files) {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.dataset.path = file.relativePath;
        tab.textContent = file.relativePath;
        tab.onclick = () => action(() => choose(file));
        tabs.append(tab);
      }
    await choose(files[0]);
  } catch {
    if (current()) body.textContent = "作品预览暂不可用。";
  }
}

function showProjectWorkTimeline(root, timeline, status) {
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  for (const [index, run] of timeline.entries()) {
    const record = element("details");
    record.className = "project-run";
    record.open = index === 0;
    const state = run.state === "done" ? "完成" : status[run.state];
    record.append(
      element(
        "summary",
        [
          projectWorkSources[run.scope] ?? "项目工作",
          projectDate(run.createdAt),
          state,
        ].join(" · "),
      ),
    );
    if (run.summary) record.append(element("p", run.summary));
    if (run.changes?.length) {
      const changes = element("ul");
      changes.setAttribute("aria-label", "改动文件");
      changes.append(...run.changes.map((name) => element("li", name)));
      record.append(changes);
    }
    const logs = element("details");
    logs.append(
      element("summary", "运行记录"),
      element("p", `${projectDate(run.createdAt)} · 已提交`),
    );
    if (run.startedAt)
      logs.append(element("p", `${projectDate(run.startedAt)} · 开始执行`));
    if (run.finishedAt)
      logs.append(element("p", `${projectDate(run.finishedAt)} · ${state}`));
    for (const { name, exitCode } of run.checks ?? [])
      logs.append(element("p", `${name} · 退出码 ${exitCode}`));
    record.append(logs);
    root.append(record);
  }
}

function bindProjectWorkGroups(container, groups, save) {
  if (!container || !groups) return;
  if (!container.firstElementChild)
    container.innerHTML =
      '<details><summary>群聊授权</summary><form class="project-work-groups" data-work-groups><label>每行填一个群号，可在后面填操作者的 QQ 号。角色的主人自动可用。</label><textarea name="groups" rows="3" aria-label="开放的群与操作者"></textarea><button>保存群聊授权</button></form></details>';
  const form = container.querySelector("[data-work-groups]");
  const text = form.elements.groups;
  const saved = groups
    .map(({ groupId, operatorIds }) => [groupId, ...operatorIds].join(" "))
    .join("\n");
  if (text.value === text.defaultValue) text.value = saved;
  text.defaultValue = saved;
  form.onsubmit = (event) => {
    event.preventDefault();
    const entries = text.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    action(() =>
      save(
        entries.map((line) => {
          const [groupId, ...operatorIds] = line.split(/[\s,，]+/);
          return { groupId, operatorIds };
        }),
      ),
    );
  };
}

async function loadProjectWork(
  panel,
  agentId,
  projectId,
  active,
  preview,
  groupGrants,
) {
  const request = (projectWorkRequests.get(panel) ?? 0) + 1;
  projectWorkRequests.set(panel, request);
  const current = () => active() && projectWorkRequests.get(panel) === request;
  const endpoint = "/api/project/work";
  const target = { agentId, projectId };
  const status = {
    queued: "工作中",
    running: "工作中",
    done: "空闲",
    stopped: "已停止",
    failed: "失败",
    interrupted: "已中断",
  };
  try {
    const {
      enabled,
      revision,
      supported,
      latest,
      featured,
      timeline = [],
      groups,
      busyElsewhere,
    } = await api(endpoint + "?" + new URLSearchParams(target));
    if (!current()) return;
    void showProjectWorkPreview(preview, target, featured, active);
    const running = latest && ["queued", "running"].includes(latest.state);
    const busy = running || latest?.exitUnverified || busyElsewhere;
    const label = latest?.exitUnverified
      ? "等待确认执行器退出"
      : busyElsewhere
        ? "角色正在处理另一项工作"
        : status[latest?.state] || "空闲";
    const artifactFailures = latest?.artifactFailures ?? [];
    const files = (latest?.artifacts ?? []).map((file) => ({
      ...file,
      readable: /\.(txt|md|csv|json|tsv|log|xml|yaml|yml)$/i.test(file.name),
    }));
    panel.innerHTML = `<div class="project-head"><h2>独立工作</h2><span class="pill">${esc(label)}</span></div>
      <div class="toolbar"><label><input type="checkbox" data-work-enabled ${enabled ? "checked" : ""}> 启用独立工作</label>${latest?.canStop ? `<button type="button" data-work-stop>${latest.exitUnverified ? "复核退出" : "停止"}</button>` : ""}</div>
      ${supported ? `<form class="toolbar" data-work-task><input name="instruction" aria-label="工作要求" placeholder="写一句工作要求" maxlength="4000" required ${busy || !enabled ? "disabled" : ""}><button ${busy || !enabled ? "disabled" : ""}>${latest && !latest.historyOnly ? "继续" : "开始"}</button>${latest && !latest.historyOnly && !busy && enabled ? '<button type="submit" data-work-new>从新工作区开始</button>' : ""}</form>` : '<p class="hint">当前后端尚无已验证的项目工作隔离环境。</p>'}
      ${running ? '<progress aria-label="项目工作正在进行"></progress>' : ""}
      ${latest?.summary ? `<article><p>${esc(latest.summary)}${latest.resetSession ? " 已新建工作会话。" : ""}</p><div data-work-files></div></article>` : ""}
      ${artifactFailures.length ? '<ul data-work-failures aria-label="未登记的附件"></ul>' : ""}
      ${timeline.length ? "<section data-work-timeline><h3>工作时间线</h3></section>" : ""}`;
    if (timeline.length)
      showProjectWorkTimeline(
        panel.querySelector("[data-work-timeline]"),
        timeline,
        status,
      );
    const post = async (actionName, data) => {
      await api(endpoint, { ...target, action: actionName, ...data });
      if (active())
        await loadProjectWork(
          panel,
          agentId,
          projectId,
          active,
          preview,
          groupGrants,
        );
    };
    panel.querySelector("[data-work-enabled]").onchange = ({ target: input }) =>
      action(() => post("toggle", { enabled: input.checked, revision }));
    bindProjectWorkGroups(groupGrants, groups, (groups) =>
      post("toggle", { enabled, revision, groups }),
    );
    const stop = panel.querySelector("[data-work-stop]");
    if (stop)
      stop.onclick = () =>
        action(() => post("stop", { workId: latest.workId }));
    const form = panel.querySelector("[data-work-task]");
    if (form)
      form.onsubmit = (event) => {
        event.preventDefault();
        const input = form.elements.instruction;
        const instruction = input.value.trim();
        if (!instruction) return;
        const parentRunId =
          latest?.historyOnly || event.submitter?.hasAttribute("data-work-new")
            ? undefined
            : latest?.workId;
        const request = JSON.stringify([instruction, parentRunId]);
        if (input.dataset.requestText !== request) {
          input.dataset.requestText = request;
          input.dataset.requestId = crypto.randomUUID();
        }
        action(() =>
          post("submit", {
            instruction,
            requestId: input.dataset.requestId,
            parentRunId,
          }),
        );
      };
    for (const { item, code } of artifactFailures) {
      const row = document.createElement("li");
      row.textContent = `附件 ${item} 未登记 · ${code}`;
      panel.querySelector("[data-work-failures]").append(row);
    }
    for (const file of files) {
      const row = document.createElement("div");
      row.className = "project-file";
      const name = document.createElement("span");
      name.textContent = file.relativePath ?? file.name;
      row.append(name);
      if (file.readable) {
        const read = document.createElement("button");
        read.textContent = "在线阅读";
        read.onclick = () => action(() => openDocument(agentId, file.fileId));
        row.append(read);
      }
      const download = document.createElement("button");
      download.textContent = "下载";
      download.onclick = () =>
        action(() => downloadDocument(agentId, file.fileId, file.name));
      row.append(download);
      panel.querySelector("[data-work-files]").append(row);
    }
    if (running || busyElsewhere)
      setTimeout(() => {
        if (current() && panel.isConnected)
          void loadProjectWork(
            panel,
            agentId,
            projectId,
            active,
            preview,
            groupGrants,
          );
      }, 1500);
  } catch {
    if (current()) panel.textContent = "暂时无法读取项目工作。";
  }
}
async function loadProjectDraft(
  container,
  agentId,
  project,
  active,
  revision,
  offset = 0,
  historyOffset = 0,
) {
  const ticket = (projectDraftRequests.get(container) || 0) + 1;
  projectDraftRequests.set(container, ticket);
  const query = new URLSearchParams({
    agentId,
    id: project.id,
    offset,
    historyOffset,
  });
  if (revision) query.set("revision", revision);
  const data = await api("/api/project?" + query);
  if (
    !active() ||
    !container.isConnected ||
    projectDraftRequests.get(container) !== ticket
  )
    return;
  const author =
    data.draft?.author === "administrator"
      ? "管理员"
      : data.draft?.author === "source-file"
        ? "来源文件"
        : "角色";
  container.innerHTML = `${data.draft ? `<h3>${esc(data.draft.title)} · 原稿修订 ${data.draft.revision}</h3><p class="hint">${esc(author)}编写 · ${data.draft.offset + 1}–${data.draft.offset + data.draft.text.length} / ${data.draft.totalChars} 字符</p><article class="document-content"><pre>${esc(data.draft.text)}</pre></article><div class="toolbar"><button type="button" data-draft-prev ${offset ? "" : "disabled"}>原稿上一页</button><button type="button" data-draft-next ${data.draft.nextOffset === null ? "disabled" : ""}>原稿下一页</button></div>` : '<p class="hint">尚未保存原稿。</p>'}${data.version.decision ? `<p>回应问题：${esc(data.version.decision.question)}</p>` : ""}${data.version.contribution ? `<details><summary>${data.version.contribution.kind === "administrator" ? "管理员" : "QQ 参与者"}原始贡献</summary><pre>${esc(data.version.contribution.text)}</pre>${data.version.contribution.truncated ? '<button type="button" data-contribution-read>阅读完整贡献</button>' : ""}</details>` : ""}<h3>完整版本历史 · ${data.historyTotal}</h3><div class="project-versions">${data.history.map((v) => `<button type="button" data-draft-version="${v.revision}">修订 ${v.revision} · ${esc(v.progress || "保存记录")}</button>`).join("")}</div><div class="toolbar"><button type="button" data-history-prev ${historyOffset ? "" : "disabled"}>较新记录</button><button type="button" data-history-next ${data.nextHistoryOffset === null ? "disabled" : ""}>更早记录</button></div><div data-draft-compare></div>`;
  const show = (rev = data.version.revision, off = 0, hist = historyOffset) =>
    action(() =>
      loadProjectDraft(container, agentId, project, active, rev, off, hist),
    );
  container
    .querySelectorAll("[data-draft-version]")
    .forEach((b) => (b.onclick = () => show(Number(b.dataset.draftVersion))));
  const next = container.querySelector("[data-draft-next]");
  if (next) {
    next.onclick = () => show(data.version.revision, data.draft.nextOffset);
    container.querySelector("[data-draft-prev]").onclick = () =>
      show(data.version.revision, Math.max(0, offset - 8000));
  }
  container.querySelector("[data-history-prev]").onclick = () =>
    show(data.version.revision, offset, Math.max(0, historyOffset - 10));
  container.querySelector("[data-history-next]").onclick = () =>
    show(data.version.revision, offset, data.nextHistoryOffset);
  const contribution = container.querySelector("[data-contribution-read]");
  if (contribution)
    contribution.onclick = () =>
      readMemory(data.version.contribution.read.id, { agentId });
  if (data.historyTotal > 1)
    bindProjectComparison(
      container.querySelector("[data-draft-compare]"),
      agentId,
      project.id,
      [
        ...new Set([
          project.revision,
          data.version.revision,
          ...data.history.map((h) => h.revision),
        ]),
      ].map((revision) => ["draft:" + revision, "修订 " + revision]),
    );
}
function bindProjectComparison(root, agentId, id, options) {
  root.innerHTML = `<details><summary>比较作品或原稿</summary><p class="hint">按完整正文比较；每份文件上限 2 MiB。变化较长时仅显示区段开头。</p><form data-compare-form class="toolbar">${select("before", "之前", options[1]?.[0] || options[0]?.[0], options)}${select("after", "之后", options[0]?.[0], options)}<button>比较变化</button></form><div data-comparison></div></details>`;
  let ticket = 0;
  root.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    const request = ++ticket;
    action(async () => {
      const values = Object.fromEntries(new FormData(event.target));
      const data = await api(
        "/api/projects/compare?" +
          new URLSearchParams({ agentId, id, ...values }),
      );
      if (!root.isConnected || ticket !== request) return;
      root.querySelector("[data-comparison]").innerHTML = data.identical
        ? "<p>两份正文完全相同。</p>"
        : `<p class="hint">变化区段：从第 ${data.before.start + 1} 个字符开始。相同的开头与结尾已省略。</p><div class="project-columns">${[
            ["之前", data.before],
            ["之后", data.after],
          ]
            .map(
              ([label, part]) =>
                `<section><h4>${label}</h4><pre class="project-diff">${esc(part.text) || "（空）"}</pre>${part.truncated ? '<p class="hint">变化区段较长，此处仅显示前 16000 字符，请打开原文继续阅读。</p>' : ""}</section>`,
            )
            .join("")}</div>`;
    });
  };
}
