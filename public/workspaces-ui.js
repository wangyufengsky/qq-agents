const wsState = {
  id: "",
  dir: "",
  treeOffset: 0,
  file: null,
  fileText: "",
  fileOffset: 0,
  fileTotalChars: 0,
  fileNextOffset: null,
  editMode: false,
  editDraft: "",
  editSummary: "",
  conflict: null,
  historyScope: "workspace",
  historyOffset: 0,
  openDiffs: new Set(),
  workspaces: [],
  tree: null,
  history: null,
  gitStatus: null,
  gitLog: null,
  gitPrs: null,
  gitError: null,
  drafts: null,
  creationDraft: null,
  draftRevision: null,
};

const wsActionLabels = {
  project_create: "新建立项",
  project_update: "更新项目说明",
  create: "新建",
  edit: "编辑",
  patch: "局部修订",
  mkdir: "建目录",
  rename: "重命名",
  import_asset: "导入资产",
  delete: "删除",
  external_create: "本机新增",
  external_edit: "本机更新",
  external_delete: "本机移除",
  git_branch: "切换分支",
  git_commit: "Git 提交",
  git_push: "Git 推送",
  git_pr_create: "创建 PR",
  git_pr_reply: "回复 PR",
  git_pr_review: "审阅 PR",
  git_pr_follow: "关注设置",
  git_pr_sync: "同步 PR 分支",
  git_sync_base: "同步工作树主线",
};

const wsScopeLabels = {
  subject: "主人格空闲",
  desktop: "桌面小窝",
  world: "星屿世界",
  qq: "已准入 QQ 聊天",
};

function wsEl(tagName, attrs = {}, children = []) {
  const el = document.createElement(tagName);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "className") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "checked" || key === "disabled" || key === "selected")
      el[key] = Boolean(value);
    else if (key === "value") el.value = value;
    else if (key === "open" && tagName === "details") el.open = Boolean(value);
    else if (key.startsWith("on") && typeof value === "function")
      el[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue;
    el.append(
      typeof child === "string" ? document.createTextNode(child) : child,
    );
  }
  return el;
}

function wsFormatBytes(bytes) {
  if (bytes === null || bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function wsFormatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function wsActorBadge(actor) {
  if (!actor) return null;
  const isAdmin = actor.type === "administrator";
  return wsEl("span", {
    className: `pill ${isAdmin ? "warn" : "accent"}`,
    title: actor.name,
    text: actor.name,
  });
}

function wsRenderDiff(diffText) {
  if (!diffText) return null;
  const pre = wsEl("pre", { className: "ws-diff" });
  const lines = diffText.split("\n");
  lines.forEach((line, index) => {
    if (index > 0) pre.append(document.createTextNode("\n"));
    if (line.startsWith("@@"))
      pre.append(wsEl("span", { className: "ws-diff-hunk", text: line }));
    else if (line.startsWith("+"))
      pre.append(wsEl("span", { className: "ws-diff-add", text: line }));
    else if (line.startsWith("-"))
      pre.append(wsEl("span", { className: "ws-diff-del", text: line }));
    else pre.append(document.createTextNode(line));
  });
  return pre;
}

function wsDefaultGit() {
  return {
    enabled: false,
    allowCommit: true,
    allowPushAndPr: false,
    allowPeerReview: false,
    useRoleApps: false,
    autoSyncBase: false,
    roleWorktrees: false,
    branchPrefix: "collab/",
    baseBranch: "",
    remote: "origin",
    auth: "token",
    tokenEnv: "QQ_GITHUB_WORKSPACE_TOKEN",
  };
}

function wsCloneConfigs() {
  return (config.sharedWorkspaces || []).map((w) => ({
    ...w,
    roles: [...(w.roles || [])],
    scopes: [...(w.scopes || ["subject", "desktop", "world", "qq"])],
    git: { ...wsDefaultGit(), ...(w.git || {}) },
  }));
}

function wsGitPanelEl(content, ws) {
  const section = wsEl("section", { className: "card ws-pane" });
  const head = wsEl("div", { className: "ws-toolbar" }, [
    wsEl("h3", { text: "Git 与 PR" }),
    wsEl("button", {
      type: "button",
      className: "ghost",
      text: "刷新 Git 状态",
      onclick: () =>
        action(async () => {
          await wsLoadGit(ws);
          wsPaint(content);
        }),
    }),
  ]);
  section.append(head);
  if (wsState.gitError) {
    section.append(wsEl("p", { className: "hint", text: wsState.gitError }));
    return section;
  }
  const st = wsState.gitStatus;
  if (!st) {
    section.append(
      wsEl("p", { className: "hint", text: "正在读取 Git 状态…" }),
    );
    return section;
  }
  const badges = wsEl("div", { className: "ws-toolbar-group" }, [
    wsEl("span", {
      className: "pill accent",
      text: `${ws.git.roleWorktrees ? "管理员分支" : "分支"}：${st.branch || "游离 HEAD"}`,
    }),
    wsEl("span", {
      className: "pill",
      text: `默认分支：${st.baseBranch}`,
    }),
    st.remoteRepo
      ? wsEl("span", { className: "pill", text: st.remoteRepo })
      : null,
    wsEl("span", {
      className: st.clean ? "pill" : "pill warn",
      text: st.clean ? "工作区干净" : `未提交变更 ${st.changes.length} 项`,
    }),
  ]);
  section.append(badges);
  if (st.baseSync) {
    const messages = {
      pending: "等待首次检查",
      fetched: "已拉取远端主线，保留管理员目录",
      partial: "已拉取远端主线，部分角色工作树无法更新",
      current: "本地与远端一致",
      updated: "已快进本地主线",
      dirty: "主线有未提交的改动，保留现场，稍后重试",
      ahead: "本地主线有未推送的提交，已保留",
      diverged: "本地与远端主线已分叉，请人工核对",
      in_use: "主线在其他工作树中使用，已保留",
      failed: "拉取或快进失败，请检查远端、认证和工作区，稍后重试",
    };
    section.append(
      wsEl("p", {
        className: "hint",
        text: [
          "主线自动同步",
          wsFormatTime(st.baseSync.checkedAt),
          messages[st.baseSync.status],
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    );
  }

  const commits = wsState.gitLog?.items || [];
  const commitList = wsEl("div", { className: "ws-list" });
  commitList.append(wsEl("strong", { text: "最近提交" }));
  if (!commits.length) {
    commitList.append(wsEl("p", { className: "hint", text: "暂无提交记录。" }));
  } else {
    for (const c of commits.slice(0, 8)) {
      commitList.append(
        wsEl("div", { className: "ws-history-head" }, [
          wsActorBadge(c.author),
          wsEl("code", { text: c.shortHash || "" }),
          wsEl("span", { text: c.subject || "" }),
          wsEl("span", { className: "hint", text: wsFormatTime(c.at) }),
        ]),
      );
    }
  }
  section.append(commitList);

  if (st.remoteRepo) {
    const prBox = wsEl("div", { className: "ws-list" });
    prBox.append(
      wsEl("strong", { text: "打开的 Pull Requests（由管理员审阅合并）" }),
    );
    const prs = wsState.gitPrs?.items || [];
    if (!prs.length) {
      prBox.append(
        wsEl("p", {
          className: "hint",
          text: wsState.gitPrs
            ? "暂无打开的 PR。"
            : "未获取 PR 列表（可能未配置 GitHub 凭据）。",
        }),
      );
    } else {
      for (const pr of prs) {
        const safeUrl =
          typeof pr.url === "string" && /^https:\/\/github\.com\//.test(pr.url)
            ? pr.url
            : "";
        prBox.append(
          wsEl("div", { className: "ws-history-head" }, [
            wsEl("span", { className: "pill", text: `#${pr.number}` }),
            safeUrl
              ? wsEl("a", {
                  href: safeUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  className: "ws-git-link",
                  text: pr.title,
                })
              : wsEl("span", { text: pr.title }),
            wsEl("span", {
              className: "hint",
              text: `${pr.head} → ${pr.base}`,
            }),
          ]),
        );
      }
    }
    section.append(prBox);
  }
  return section;
}

function wsBreadcrumbEl(content) {
  const nav = wsEl("div", { className: "ws-breadcrumb" });
  const goDir = (dir) => () =>
    action(async () => {
      wsState.dir = dir;
      wsState.treeOffset = 0;
      await wsLoadTree();
      await wsLoadHistory();
      wsPaint(content);
    });
  nav.append(
    wsEl("button", {
      type: "button",
      className: "ghost",
      text: "根目录",
      onclick: goDir(""),
    }),
  );
  const parts = wsState.dir ? wsState.dir.split("/") : [];
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    nav.append(
      wsEl("span", { text: "/" }),
      wsEl("button", {
        type: "button",
        className: "ghost",
        text: part,
        onclick: goDir(acc),
      }),
    );
  }
  return nav;
}

function wsTreeEl(content) {
  const tree = wsState.tree;
  if (!tree) return wsEl("p", { className: "hint", text: "正在读取目录…" });
  const items = tree.items || [];
  if (!items.length)
    return wsEl("div", { className: "ws-list" }, [
      wsEl("p", { className: "hint", text: "当前目录为空。" }),
    ]);
  const list = wsEl("div", { className: "ws-list" });
  for (const item of items) {
    const active =
      item.kind === "file" && wsState.file?.path === item.path ? " active" : "";
    const iconText = item.kind === "dir" ? "📁" : item.isText ? "📄" : "📦";
    const meta = wsEl("div", { className: "ws-row-meta" });
    if (item.kind === "dir") {
      meta.append(wsEl("span", { className: "hint", text: "目录" }));
    } else {
      const badge = wsActorBadge(item.lastActor);
      if (badge) meta.append(badge);
      meta.append(
        wsEl("span", { text: wsFormatBytes(item.bytes) }),
        wsEl("span", { text: wsFormatTime(item.updatedAt) }),
      );
    }
    const nameBtn = wsEl("button", {
      type: "button",
      className: "ws-row-name",
      title: item.path,
      text: item.name,
      onclick:
        item.kind === "dir"
          ? () =>
              action(async () => {
                wsState.dir = item.path;
                wsState.treeOffset = 0;
                await wsLoadTree();
                await wsLoadHistory();
                wsPaint(content);
              })
          : () =>
              action(async () => {
                await wsOpenFile(item.path, 0);
                if (wsState.historyScope === "file") {
                  wsState.historyOffset = 0;
                  await wsLoadHistory();
                }
                wsPaint(content);
              }),
    });
    list.append(
      wsEl("div", { className: `ws-row${active}` }, [
        wsEl("div", { className: "ws-row-main" }, [
          wsEl("span", { "aria-hidden": "true", text: iconText }),
          nameBtn,
        ]),
        meta,
      ]),
    );
  }
  if ((tree.offset || 0) === 0 && tree.nextOffset === null) return list;
  const frag = document.createDocumentFragment();
  frag.append(
    list,
    wsEl("div", { className: "ws-pager" }, [
      wsEl("span", { text: `共 ${tree.total ?? items.length} 项` }),
      wsEl("div", { className: "ws-toolbar-group" }, [
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "上一页",
          disabled: !tree.offset,
          onclick: () =>
            action(async () => {
              wsState.treeOffset = Math.max(0, (tree.offset || 0) - 100);
              await wsLoadTree();
              wsPaint(content);
            }),
        }),
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "下一页",
          disabled: tree.nextOffset === null,
          onclick: () =>
            action(async () => {
              if (tree.nextOffset === null) return;
              wsState.treeOffset = tree.nextOffset;
              await wsLoadTree();
              wsPaint(content);
            }),
        }),
      ]),
    ]),
  );
  return frag;
}

function wsViewerEl(content) {
  const file = wsState.file;
  if (!file) {
    return wsEl("div", {
      className: "card empty",
      text: "选择左侧文件查看正文或在线编辑；也可以直接在当前目录新建文本文件或子目录。",
    });
  }
  const actions = wsEl("div", { className: "ws-toolbar-group" });
  if (file.isText) {
    if (wsState.editMode) {
      actions.append(
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "取消编辑",
          onclick: () => {
            wsState.editMode = false;
            wsState.conflict = null;
            wsPaint(content);
          },
        }),
        wsEl("button", {
          type: "button",
          className: "primary",
          text: "保存（管理员）",
          onclick: () =>
            action(async () => {
              try {
                await api("/api/workspaces/write", {
                  workspaceId: wsState.id,
                  action: "edit",
                  path: wsState.file.path,
                  baseEtag: wsState.file.etag,
                  text: wsState.editDraft,
                  ...(wsState.editSummary.trim()
                    ? { summary: wsState.editSummary.trim() }
                    : {}),
                });
                notice("已保存修改并记录到编辑历史。");
                await wsOpenFile(wsState.file.path, 0);
                await wsLoadData();
                wsPaint(content);
              } catch (err) {
                if (err.code === "WORKSPACE_REVISION_CONFLICT") {
                  wsState.conflict = {
                    latestEtag: err.latestEtag,
                    lastActor: err.lastActor,
                  };
                  wsPaint(content);
                  return;
                }
                throw err;
              }
            }),
        }),
      );
    } else {
      actions.append(
        wsEl("button", {
          type: "button",
          className: "primary",
          text: "编辑全文",
          onclick: () =>
            action(async () => {
              await wsStartEdit();
              wsPaint(content);
            }),
        }),
      );
    }
  }
  actions.append(
    wsEl("button", {
      type: "button",
      className: "danger",
      text: "删除",
      onclick: () =>
        action(async () => {
          const targetPath = file.path;
          await api("/api/workspaces/delete", {
            workspaceId: wsState.id,
            path: targetPath,
            baseEtag: wsState.file?.etag,
            summary: "管理员在管理台删除",
          });
          notice(`已删除 ${targetPath}`);
          wsState.file = null;
          wsState.editMode = false;
          await wsLoadData();
          wsPaint(content);
        }),
    }),
  );
  const head = wsEl("div", { className: "ws-toolbar" }, [
    wsEl("div", { className: "ws-toolbar-group" }, [
      wsEl("strong", { title: file.path, text: file.path }),
      wsActorBadge(file.lastActor),
      wsEl("span", { className: "hint", text: wsFormatBytes(file.bytes) }),
    ]),
    actions,
  ]);
  const frag = document.createDocumentFragment();
  frag.append(head);
  if (!file.isText) {
    frag.append(
      wsEl("p", { className: "hint" }, [
        "这是二进制文件，不支持在线文本预览或编辑。etag：",
        wsEl("code", { text: file.etag || "" }),
      ]),
    );
    return frag;
  }
  if (wsState.editMode) {
    if (wsState.conflict) {
      frag.append(
        wsEl("div", { className: "ws-conflict" }, [
          "版本冲突：文件已被 ",
          wsEl("strong", { text: wsState.conflict.lastActor?.name || "他人" }),
          " 更新（最新 etag：",
          wsEl("code", {
            text: (wsState.conflict.latestEtag || "").slice(0, 12),
          }),
          "）。你的草稿仍保留在下方。 ",
          wsEl("button", {
            type: "button",
            className: "ghost",
            text: "重新加载最新版本",
            onclick: () =>
              action(async () => {
                await wsOpenFile(wsState.file.path, 0);
                await wsStartEdit();
                wsPaint(content);
              }),
          }),
        ]),
      );
    }
    const summaryInput = wsEl("input", {
      id: "ws-edit-summary",
      value: wsState.editSummary,
      placeholder: "例如：润色第二段对白",
      maxlength: "200",
      oninput: (e) => {
        wsState.editSummary = e.target.value;
      },
    });
    const textArea = wsEl("textarea", {
      id: "ws-edit-text",
      className: "ws-editor-area",
      spellcheck: "false",
      oninput: (e) => {
        wsState.editDraft = e.target.value;
      },
    });
    textArea.value = wsState.editDraft;
    frag.append(
      wsEl("label", {}, ["编辑说明（可选）", summaryInput]),
      textArea,
    );
    return frag;
  }
  frag.append(
    wsEl("pre", { className: "ws-reader-pre", text: wsState.fileText }),
  );
  const pager = wsEl("div", { className: "ws-pager" });
  if (wsState.fileOffset > 0 || wsState.fileNextOffset !== null) {
    pager.append(
      wsEl("span", {
        text: `字符 ${wsState.fileOffset + 1}–${wsState.fileOffset + wsState.fileText.length} / 共 ${wsState.fileTotalChars}`,
      }),
      wsEl("div", { className: "ws-toolbar-group" }, [
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "上一页",
          disabled: wsState.fileOffset === 0,
          onclick: () =>
            action(async () => {
              await wsOpenFile(
                wsState.file.path,
                Math.max(0, wsState.fileOffset - 8000),
              );
              wsPaint(content);
            }),
        }),
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "下一页",
          disabled: wsState.fileNextOffset === null,
          onclick: () =>
            action(async () => {
              if (wsState.fileNextOffset === null) return;
              await wsOpenFile(wsState.file.path, wsState.fileNextOffset);
              wsPaint(content);
            }),
        }),
      ]),
    );
  } else {
    pager.append(wsEl("span", { text: `共 ${wsState.fileTotalChars} 字符` }));
  }
  frag.append(pager);
  return frag;
}

function wsHistoryEl(content) {
  const hist = wsState.history;
  const scopeTabs = wsEl("div", { className: "ws-toolbar-group" }, [
    wsEl("button", {
      type: "button",
      className: wsState.historyScope === "workspace" ? "primary" : "ghost",
      text: "整个工作区",
      onclick: () =>
        action(async () => {
          wsState.historyScope = "workspace";
          wsState.historyOffset = 0;
          await wsLoadHistory();
          wsPaint(content);
        }),
    }),
    wsEl("button", {
      type: "button",
      className: wsState.historyScope === "file" ? "primary" : "ghost",
      text: "当前文件",
      disabled: !wsState.file,
      onclick: () =>
        action(async () => {
          wsState.historyScope = "file";
          wsState.historyOffset = 0;
          await wsLoadHistory();
          wsPaint(content);
        }),
    }),
  ]);
  const frag = document.createDocumentFragment();
  frag.append(
    wsEl("div", { className: "ws-toolbar" }, [
      wsEl("h3", { text: "编辑历史" }),
      scopeTabs,
    ]),
  );
  if (!hist) {
    frag.append(wsEl("p", { className: "hint", text: "正在读取历史…" }));
    return frag;
  }
  const list = wsEl("div", { className: "ws-list" });
  const items = hist.items || [];
  if (!items.length) {
    list.append(wsEl("p", { className: "hint", text: "还没有编辑记录。" }));
  } else {
    for (const item of items) {
      const open = wsState.openDiffs.has(item.id);
      const head = wsEl("div", { className: "ws-history-head" }, [
        wsActorBadge(item.actor),
        wsEl("span", {
          className: "pill",
          text: wsActionLabels[item.action] || item.action,
        }),
        wsEl("code", { title: item.path, text: item.path }),
        wsEl("span", { className: "hint", text: item.summary }),
        wsEl("span", { className: "hint", text: wsFormatTime(item.createdAt) }),
      ]);
      if (item.hasDiff) {
        head.append(
          wsEl("button", {
            type: "button",
            className: "ghost",
            text: open ? "收起改动" : "查看改动",
            onclick: () => {
              if (wsState.openDiffs.has(item.id))
                wsState.openDiffs.delete(item.id);
              else wsState.openDiffs.add(item.id);
              wsPaint(content);
            },
          }),
        );
      }
      const article = wsEl("article", { className: "ws-history-item" }, [head]);
      if (open) {
        const diffEl = wsRenderDiff(item.diff);
        if (diffEl) article.append(diffEl);
      }
      list.append(article);
    }
  }
  frag.append(
    list,
    wsEl("div", { className: "ws-pager" }, [
      wsEl("span", { text: `共 ${hist.total} 条记录` }),
      wsEl("div", { className: "ws-toolbar-group" }, [
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "上一页",
          disabled: hist.offset === 0,
          onclick: () =>
            action(async () => {
              wsState.historyOffset = Math.max(0, wsState.historyOffset - 20);
              await wsLoadHistory();
              wsPaint(content);
            }),
        }),
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "下一页",
          disabled: hist.nextOffset === null,
          onclick: () =>
            action(async () => {
              wsState.historyOffset = hist.nextOffset ?? wsState.historyOffset;
              await wsLoadHistory();
              wsPaint(content);
            }),
        }),
      ]),
    ]),
  );
  return frag;
}

function wsCreationSettings(agents) {
  const draft = wsState.creationDraft;
  return wsEl("section", { className: "ws-config-card" }, [
    wsEl("strong", { text: "角色自主立项" }),
    wsEl("p", {
      className: "hint",
      text: "选中的角色都能用本机 gh 账号创建 GitHub 私库，并共同参与新项目。留空关闭建仓。新项目只开放给主人格、桌面和星屿世界。创建者担任 Maintainer，维护项目名称和说明。",
    }),
    wsEl(
      "div",
      { className: "ws-checks" },
      agents.map((a) =>
        wsEl("label", {}, [
          wsEl("input", {
            type: "checkbox",
            checked: draft.roles.includes(a.id),
            onchange: (e) => {
              const ids = new Set(draft.roles);
              if (e.target.checked) ids.add(a.id);
              else ids.delete(a.id);
              draft.roles = [...ids];
            },
          }),
          "允许建仓和参与 · " + a.name,
        ]),
      ),
    ),
    wsEl("div", { className: "ws-form-grid" }, [
      wsEl("label", {}, [
        "GitHub 个人账号",
        wsEl("input", {
          value: draft.owner,
          placeholder: "与 gh 登录名一致",
          oninput: (e) => {
            draft.owner = e.target.value;
          },
        }),
      ]),
      wsEl("label", {}, [
        "新项目存放目录",
        wsEl("input", {
          value: draft.root,
          placeholder: "已有的独立目录绝对路径",
          oninput: (e) => {
            draft.root = e.target.value;
          },
        }),
      ]),
    ]),
    wsEl("p", {
      className: "hint",
      text: "只为新库接入所选角色已绑定的 GitHub App，自动启用独立工作树、主线同步与 PR 互审。合并由管理员决定。取消勾选不会收回旧项目或 GitHub 的访问权。",
    }),
  ]);
}

function wsSettingsEl(content) {
  const drafts = wsState.drafts ?? wsCloneConfigs();
  wsState.drafts = drafts;
  const agents = config.agents || [];
  const list = wsEl("div", { className: "ws-list" });
  if (!drafts.length) {
    list.append(wsEl("p", { className: "hint", text: "尚未配置共享工作区。" }));
  } else {
    drafts.forEach((w, idx) => {
      const roleChecks = wsEl("div", { className: "ws-checks" });
      if (!agents.length) {
        roleChecks.append(
          wsEl("span", { className: "hint", text: "暂无角色" }),
        );
      } else {
        for (const a of agents) {
          roleChecks.append(
            wsEl("label", {}, [
              wsEl("input", {
                type: "checkbox",
                checked: (w.roles || []).includes(a.id),
                onchange: (e) => {
                  const set = new Set(w.roles || []);
                  if (e.target.checked) set.add(a.id);
                  else set.delete(a.id);
                  w.roles = [...set];
                },
              }),
              a.name,
            ]),
          );
        }
      }
      const scopeChecks = wsEl("div", { className: "ws-checks" });
      for (const [key, label] of Object.entries(wsScopeLabels)) {
        scopeChecks.append(
          wsEl("label", {}, [
            wsEl("input", {
              type: "checkbox",
              checked: (w.scopes || []).includes(key),
              onchange: (e) => {
                const set = new Set(w.scopes || []);
                if (e.target.checked) set.add(key);
                else set.delete(key);
                w.scopes = [...set];
                if (w.git?.enabled) wsPaint(content);
              },
            }),
            label,
          ]),
        );
      }
      const maxMiB = Math.max(
        1,
        Math.round((w.maxFileBytes || 2097152) / (1024 * 1024)) || 2,
      );
      const descArea = wsEl("textarea", {
        rows: "2",
        placeholder: "说明目录用途、章节规范或协作约定",
        oninput: (e) => {
          w.description = e.target.value;
        },
      });
      descArea.value = w.description || "";
      list.append(
        wsEl("div", { className: "ws-config-card" }, [
          wsEl("div", { className: "ws-toolbar" }, [
            wsEl("strong", { text: `工作区 #${idx + 1}` }),
            wsEl("button", {
              type: "button",
              className: "danger",
              text: "移除",
              onclick: () => {
                wsState.drafts.splice(idx, 1);
                wsPaint(content);
              },
            }),
          ]),
          wsEl("div", { className: "ws-form-grid" }, [
            wsEl("label", {}, [
              "ID（英文小写/数字/-/_）",
              wsEl("input", {
                value: w.id || "",
                placeholder: "story-studio",
                oninput: (e) => {
                  w.id = e.target.value;
                },
              }),
            ]),
            wsEl("label", {}, [
              "名称",
              wsEl("input", {
                value: w.name || "",
                placeholder: "共同创作室",
                oninput: (e) => {
                  w.name = e.target.value;
                },
              }),
            ]),
            wsEl("label", {}, [
              "本机目录绝对路径",
              wsEl("input", {
                value: w.root || "",
                placeholder: "/path/to/shared-workspace",
                oninput: (e) => {
                  w.root = e.target.value;
                },
              }),
            ]),
            wsEl("label", {}, [
              "单文件上限（MiB）",
              wsEl("input", {
                type: "number",
                min: "1",
                max: "20",
                value: String(maxMiB),
                oninput: (e) => {
                  const n = Math.min(
                    20,
                    Math.max(1, Number(e.target.value) || 2),
                  );
                  w.maxFileBytes = n * 1024 * 1024;
                },
              }),
            ]),
          ]),
          wsEl("label", {}, ["创作说明（角色进入时可见）", descArea]),
          w.maintainerId
            ? wsEl("label", {}, [
                "项目维护者（Maintainer）",
                wsEl(
                  "select",
                  {
                    onchange: (e) => {
                      w.maintainerId = e.target.value;
                    },
                  },
                  [
                    wsEl("option", { value: "", text: "取消指定" }),
                    ...agents.map((a) =>
                      wsEl("option", {
                        value: a.id,
                        text: a.name,
                        selected: a.id === w.maintainerId,
                      }),
                    ),
                  ],
                ),
              ])
            : null,
          wsEl("div", {}, [
            wsEl("div", {
              className: "hint",
              text: "参与角色（全不选 = 全部角色共享）",
            }),
            roleChecks,
          ]),
          wsEl("div", {}, [
            wsEl("div", { className: "hint", text: "允许访问的场景" }),
            scopeChecks,
          ]),
          wsEl("div", { className: "ws-checks" }, [
            wsEl("label", {}, [
              wsEl("input", {
                type: "checkbox",
                checked: w.enabled !== false,
                onchange: (e) => {
                  w.enabled = e.target.checked;
                },
              }),
              "启用",
            ]),
            wsEl("label", {}, [
              wsEl("input", {
                type: "checkbox",
                checked: Boolean(w.allowDelete),
                onchange: (e) => {
                  w.allowDelete = e.target.checked;
                },
              }),
              "允许角色删除文件",
            ]),
            wsEl("label", {}, [
              wsEl("input", {
                type: "checkbox",
                checked: w.allowImportAsset !== false,
                onchange: (e) => {
                  w.allowImportAsset = e.target.checked;
                },
              }),
              "允许角色导入文件库资产",
            ]),
          ]),
          (() => {
            const git = w.git || (w.git = wsDefaultGit());
            const tokenInput = wsEl("input", {
              type: "password",
              autocomplete: "off",
              placeholder: "github_pat_...（仅写入私有 secrets.json，不回显）",
            });
            const privacyWarn =
              git.enabled && (w.scopes || []).includes("qq")
                ? wsEl("div", {
                    className: "ws-privacy-warn",
                    text: "注意：同时开启 Git 协作与「已准入 QQ 聊天」场景时，角色在群聊/私聊中也能读取该仓库（含私有库）内容。如需限制范围，请取消勾选 QQ 场景。",
                  })
                : null;
            return wsEl("div", { className: "ws-git-section" }, [
              wsEl("strong", { text: "Git / GitHub 协作（支持私有库 PR）" }),
              privacyWarn,
              wsEl("div", { className: "ws-checks" }, [
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    checked: Boolean(git.enabled),
                    onchange: (e) => {
                      git.enabled = e.target.checked;
                      wsPaint(content);
                    },
                  }),
                  "启用 Git 协作",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    checked: git.allowCommit !== false,
                    onchange: (e) => {
                      git.allowCommit = e.target.checked;
                    },
                  }),
                  "允许角色在协作分支提交（同时开启独立工作树和自动同步时，可带着草稿主动同步主线）",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    checked: Boolean(git.allowPushAndPr),
                    onchange: (e) => {
                      git.allowPushAndPr = e.target.checked;
                      wsPaint(content);
                    },
                  }),
                  "允许角色推送、创建并回复自己的 PR（支持处理 PR 冲突，合并由管理员决定）",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    checked: Boolean(git.allowPeerReview),
                    disabled: !git.allowPushAndPr,
                    onchange: (e) => {
                      git.allowPeerReview = e.target.checked;
                    },
                  }),
                  "允许角色互审、邀请和关注 PR（需允许推送与 PR，只提意见）",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    checked: Boolean(git.useRoleApps),
                    onchange: (e) => {
                      git.useRoleApps = e.target.checked;
                      wsPaint(content);
                    },
                  }),
                  "角色使用各自的 GitHub App（未绑定时不会借用管理员身份）",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    disabled: !git.enabled,
                    checked: Boolean(git.autoSyncBase),
                    onchange: (e) => {
                      git.autoSyncBase = e.target.checked;
                    },
                  }),
                  "自动同步默认分支（后台每 3 分钟拉取，切换协作分支时再检查，只快进。独立工作树未跟上时会提醒对应角色，可能消耗模型额度）",
                ]),
                wsEl("label", {}, [
                  wsEl("input", {
                    type: "checkbox",
                    disabled: !git.enabled,
                    checked: Boolean(git.enabled && git.roleWorktrees),
                    onchange: (e) => {
                      git.roleWorktrees = e.target.checked;
                    },
                  }),
                  git.enabled
                    ? "每个角色使用独立工作树（在仓库旁自动创建，保留管理员目录，启用前请先交接未提交的稿件）"
                    : "每个角色使用独立工作树（Git 协作关闭时共用原目录，已建工作树保留）",
                ]),
              ]),
              wsEl("div", { className: "ws-form-grid" }, [
                wsEl("label", {}, [
                  "协作分支前缀（以 / 结尾）",
                  wsEl("input", {
                    value: git.branchPrefix || "collab/",
                    placeholder: "collab/",
                    oninput: (e) => {
                      git.branchPrefix = e.target.value;
                    },
                  }),
                ]),
                wsEl("label", {}, [
                  "默认分支（留空自动识别）",
                  wsEl("input", {
                    value: git.baseBranch || "",
                    placeholder: "main",
                    oninput: (e) => {
                      git.baseBranch = e.target.value;
                    },
                  }),
                ]),
                wsEl("label", {}, [
                  git.useRoleApps
                    ? "管理员浏览 GitHub 的认证方式"
                    : "GitHub 认证方式",
                  wsEl(
                    "select",
                    {
                      value: git.auth || "token",
                      onchange: (e) => {
                        git.auth = e.target.value;
                        wsPaint(content);
                      },
                    },
                    [
                      wsEl("option", {
                        value: "token",
                        selected: (git.auth || "token") === "token",
                        text: "专用 Fine-grained Token",
                      }),
                      wsEl("option", {
                        value: "gh",
                        selected: git.auth === "gh",
                        text: "本机 gh CLI 登录",
                      }),
                    ],
                  ),
                ]),
                wsEl("label", {}, [
                  "Token 环境变量名",
                  wsEl("input", {
                    value: git.tokenEnv || "QQ_GITHUB_WORKSPACE_TOKEN",
                    placeholder: "QQ_GITHUB_WORKSPACE_TOKEN",
                    oninput: (e) => {
                      git.tokenEnv = e.target.value;
                    },
                  }),
                ]),
              ]),
              git.auth !== "gh"
                ? wsEl("div", { className: "ws-inline-form" }, [
                    tokenInput,
                    wsEl("button", {
                      type: "button",
                      className: "ghost",
                      text: "保存令牌",
                      onclick: () =>
                        action(async () => {
                          const tokenVal = tokenInput.value.trim();
                          if (!tokenVal) {
                            notice("请先输入 fine-grained GitHub Token。");
                            return;
                          }
                          await api("/api/workspaces/git/credential", {
                            workspaceId: (w.id || "").trim(),
                            token: tokenVal,
                          });
                          tokenInput.value = "";
                          notice(
                            "已安全保存 GitHub Token（请先确保工作区配置已保存且启用 Git）。",
                          );
                        }),
                    }),
                  ])
                : null,
            ]);
          })(),
        ]),
      );
    });
  }
  const details = wsEl("details", {
    className: "card fold",
    "data-fold": "workspace-settings",
    open: foldOpen("workspace-settings", drafts.length === 0),
  });
  details.append(
    wsEl("summary", {}, [
      wsEl("span", { className: "fold-title", text: "工作区配置" }),
      wsEl("span", {
        className: "fold-summary",
        text: `已配置 ${drafts.length} 个`,
      }),
    ]),
    wsEl("div", { className: "fold-body ws-pane" }, [
      wsEl("p", {
        className: "hint",
        text: "配置目录不能与桥接数据目录、用户家目录、系统根目录或角色私有文件库重叠。直接在本机修改目录文件后，系统会自动归属为「管理员」并记录改动。",
      }),
      list,
      wsCreationSettings(agents),
      wsEl("div", { className: "ws-toolbar" }, [
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "+ 新增工作区",
          onclick: () => {
            wsState.drafts = wsState.drafts || wsCloneConfigs();
            wsState.drafts.push({
              id: `studio-${wsState.drafts.length + 1}`,
              name: "共享创作室",
              description: "",
              root: "",
              enabled: true,
              roles: [],
              scopes: ["subject", "desktop", "world", "qq"],
              allowDelete: false,
              allowImportAsset: true,
              maxFileBytes: 2 * 1024 * 1024,
              git: wsDefaultGit(),
            });
            wsPaint(content);
          },
        }),
        wsEl("button", {
          type: "button",
          className: "primary",
          text: "保存工作区配置",
          onclick: () =>
            action(async () => {
              const next = structuredClone(config);
              const creation = wsState.creationDraft;
              next.workspaceCreation = creation.roles.length
                ? {
                    root: creation.root.trim(),
                    owner: creation.owner.trim(),
                    roles: [...creation.roles],
                  }
                : null;
              next.sharedWorkspaces = (wsState.drafts || []).map((w) => {
                const git = w.git || wsDefaultGit();
                return {
                  id: (w.id || "").trim(),
                  name: (w.name || "").trim(),
                  ...(w.maintainerId && { maintainerId: w.maintainerId }),
                  description: (w.description || "").trim(),
                  root: (w.root || "").trim(),
                  enabled: w.enabled !== false,
                  roles: [...(w.roles || [])],
                  scopes: [...(w.scopes || [])],
                  allowDelete: Boolean(w.allowDelete),
                  allowImportAsset: w.allowImportAsset !== false,
                  maxFileBytes: w.maxFileBytes || 2 * 1024 * 1024,
                  git: {
                    enabled: Boolean(git.enabled),
                    allowCommit: git.allowCommit !== false,
                    allowPushAndPr: Boolean(git.allowPushAndPr),
                    ...(git.allowPeerReview && { allowPeerReview: true }),
                    ...(git.useRoleApps && { useRoleApps: true }),
                    ...(git.autoSyncBase && { autoSyncBase: true }),
                    ...(git.roleWorktrees && { roleWorktrees: true }),
                    branchPrefix: (git.branchPrefix || "collab/").trim(),
                    ...((git.baseBranch || "").trim()
                      ? { baseBranch: git.baseBranch.trim() }
                      : {}),
                    remote: (git.remote || "origin").trim(),
                    auth: git.auth === "gh" ? "gh" : "token",
                    tokenEnv: (
                      git.tokenEnv || "QQ_GITHUB_WORKSPACE_TOKEN"
                    ).trim(),
                  },
                };
              });
              const result = await api(
                "/api/config",
                { config: next, revision: wsState.draftRevision },
                "PUT",
              );
              wsState.drafts = null;
              await load();
              notice(savedNotice(result));
            }),
        }),
      ]),
    ]),
  );
  return details;
}

function wsPaint(content) {
  const page = wsEl("div", { className: "ws-page" });
  if (!wsState.workspaces.length) {
    page.append(
      wsEl("div", {
        className: "card empty",
        text: "还没有共享工作区。展开下方「工作区配置」添加一个本机目录即可开始共同创作。",
      }),
    );
  } else {
    const ws = wsState.workspaces.find((w) => w.id === wsState.id);
    const selectEl = wsEl("select", {
      id: "ws-select",
      onchange: (e) =>
        action(async () => {
          wsState.id = e.target.value;
          wsState.dir = "";
          wsState.treeOffset = 0;
          wsState.file = null;
          wsState.editMode = false;
          wsState.conflict = null;
          wsState.historyOffset = 0;
          await wsLoadData();
          wsPaint(content);
        }),
    });
    for (const w of wsState.workspaces) {
      selectEl.append(
        wsEl("option", {
          value: w.id,
          selected: w.id === wsState.id,
          text: `${w.name}${w.enabled ? "" : "（已停用）"}${w.rootValid ? "" : "（目录无效）"}`,
        }),
      );
    }
    const leftGroup = wsEl("div", { className: "ws-toolbar-group" }, [
      wsEl("label", { className: "sr-only", text: "选择工作区" }),
      selectEl,
      ws?.maintainerId
        ? wsEl("span", {
            className: "pill",
            text:
              "Maintainer · " +
              (config.agents.find((a) => a.id === ws.maintainerId)?.name ??
                ws.maintainerId),
          })
        : null,
      ws && !ws.rootValid
        ? wsEl("span", { className: "pill off", text: "目录不可用" })
        : null,
      ws && ws.allowDelete
        ? wsEl("span", { className: "pill warn", text: "允许角色删除" })
        : null,
    ]);
    const headerCard = wsEl("div", { className: "card ws-pane" }, [
      wsEl("div", { className: "ws-toolbar" }, [
        leftGroup,
        wsEl("div", { className: "ws-toolbar-group" }, [
          wsEl("button", {
            type: "button",
            className: "ghost",
            text: "刷新并核对本机改动",
            onclick: () =>
              action(async () => {
                await wsLoadData();
                if (wsState.file && !wsState.editMode) {
                  try {
                    await wsOpenFile(wsState.file.path, wsState.fileOffset);
                  } catch {
                    wsState.file = null;
                  }
                }
                wsPaint(content);
              }),
          }),
        ]),
      ]),
      ws?.description
        ? wsEl("p", { className: "hint", text: ws.description })
        : null,
    ]);

    const newPathInput = wsEl("input", {
      id: "ws-new-path",
      placeholder: "新文件或目录名，如 notes.md",
      required: true,
      maxlength: "200",
    });
    const createForm = wsEl(
      "form",
      {
        id: "ws-create-form",
        className: "ws-inline-form",
        onsubmit: (e) => {
          e.preventDefault();
          action(async () => {
            const raw = newPathInput.value.trim();
            if (!raw) return;
            const fullPath = wsState.dir ? `${wsState.dir}/${raw}` : raw;
            await api("/api/workspaces/write", {
              workspaceId: wsState.id,
              action: "create",
              path: fullPath,
              text: "",
              summary: "管理员新建文件",
            });
            notice(`已新建 ${fullPath}`);
            await wsOpenFile(fullPath, 0);
            await wsStartEdit();
            await wsLoadData();
            wsPaint(content);
          });
        },
      },
      [
        newPathInput,
        wsEl("button", {
          type: "submit",
          className: "primary",
          text: "新建文件",
        }),
        wsEl("button", {
          type: "button",
          className: "ghost",
          text: "新建目录",
          onclick: () =>
            action(async () => {
              const raw = newPathInput.value.trim();
              if (!raw) return;
              const fullPath = wsState.dir ? `${wsState.dir}/${raw}` : raw;
              await api("/api/workspaces/write", {
                workspaceId: wsState.id,
                action: "mkdir",
                path: fullPath,
                summary: "管理员新建目录",
              });
              notice(`已新建目录 ${fullPath}`);
              await wsLoadData();
              wsPaint(content);
            }),
        }),
      ],
    );

    const layout = wsEl("div", { className: "ws-layout" }, [
      wsEl("section", { className: "card ws-pane" }, [
        wsEl("div", { className: "ws-toolbar" }, [
          wsEl("h3", { text: "目录文件" }),
          wsBreadcrumbEl(content),
        ]),
        wsTreeEl(content),
        createForm,
      ]),
      wsEl("section", { className: "card ws-pane" }, [wsViewerEl(content)]),
    ]);

    page.append(
      headerCard,
      layout,
      ...(ws?.git?.enabled ? [wsGitPanelEl(content, ws)] : []),
      wsEl("section", { className: "card ws-pane" }, [wsHistoryEl(content)]),
    );
  }
  page.append(wsSettingsEl(content));
  content.replaceChildren(page);
}

async function wsLoadTree() {
  const activeWs = wsState.workspaces.find((w) => w.id === wsState.id);
  if (!activeWs?.rootValid) {
    wsState.tree = null;
    return;
  }
  wsState.tree = await api(
    `/api/workspaces/tree?id=${encodeURIComponent(wsState.id)}&path=${encodeURIComponent(wsState.dir)}&offset=${wsState.treeOffset}&limit=100`,
  );
}

async function wsLoadData() {
  const list = await api("/api/workspaces");
  wsState.workspaces = list.workspaces || [];
  if (!wsState.workspaces.some((w) => w.id === wsState.id)) {
    wsState.id = wsState.workspaces[0]?.id || "";
    wsState.dir = "";
    wsState.treeOffset = 0;
    wsState.file = null;
    wsState.editMode = false;
    wsState.conflict = null;
    wsState.historyOffset = 0;
  }
  if (!wsState.id) {
    wsState.tree = null;
    wsState.history = null;
    wsState.gitStatus = null;
    wsState.gitLog = null;
    wsState.gitPrs = null;
    wsState.gitError = null;
    return;
  }
  const activeWs = wsState.workspaces.find((w) => w.id === wsState.id);
  await wsLoadTree();
  await wsLoadGit(activeWs);
  await wsLoadHistory();
}

async function wsLoadGit(activeWs) {
  wsState.gitStatus = null;
  wsState.gitLog = null;
  wsState.gitPrs = null;
  wsState.gitError = null;
  if (!activeWs?.rootValid || !activeWs?.git?.enabled) return;
  try {
    wsState.gitStatus = await api(
      `/api/workspaces/git?id=${encodeURIComponent(activeWs.id)}&kind=status`,
    );
    wsState.gitLog = await api(
      `/api/workspaces/git?id=${encodeURIComponent(activeWs.id)}&kind=log&limit=8`,
    );
    if (wsState.gitStatus?.remoteRepo) {
      try {
        wsState.gitPrs = await api(
          `/api/workspaces/git?id=${encodeURIComponent(activeWs.id)}&kind=pr_list&state=open&limit=10`,
        );
      } catch {
        wsState.gitPrs = null;
      }
    }
  } catch (err) {
    wsState.gitError = err.message || "无法读取 Git 状态。";
  }
}

async function wsLoadHistory() {
  if (!wsState.id) {
    wsState.history = null;
    return;
  }
  const pathParam =
    wsState.historyScope === "file" && wsState.file
      ? `&path=${encodeURIComponent(wsState.file.path)}`
      : "";
  wsState.history = await api(
    `/api/workspaces/history?id=${encodeURIComponent(wsState.id)}${pathParam}&offset=${wsState.historyOffset}&limit=20&includeDiff=1`,
  );
}

async function wsOpenFile(filePath, offset = 0) {
  const data = await api(
    `/api/workspaces/read?id=${encodeURIComponent(wsState.id)}&path=${encodeURIComponent(filePath)}&offset=${offset}&maxChars=8000`,
  );
  wsState.file = data;
  wsState.fileText = data.text || "";
  wsState.fileOffset = data.offset || 0;
  wsState.fileTotalChars = data.totalChars || 0;
  wsState.fileNextOffset = data.nextOffset ?? null;
  wsState.editMode = false;
  wsState.conflict = null;
}

async function wsStartEdit() {
  if (!wsState.file?.isText) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    let full = "";
    let offset = 0;
    let firstEtag = null;
    let last = wsState.file;
    let stale = false;
    for (let i = 0; i < 40; i++) {
      const page = await api(
        `/api/workspaces/read?id=${encodeURIComponent(wsState.id)}&path=${encodeURIComponent(wsState.file.path)}&offset=${offset}&maxChars=16000`,
      );
      if (firstEtag === null) firstEtag = page.etag;
      else if (page.etag !== firstEtag) {
        stale = true;
        break;
      }
      full += page.text || "";
      last = page;
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    if (stale) {
      if (attempt === 0) continue;
      notice("文件在加载期间被他人更新，请刷新后重试编辑。");
      return;
    }
    if (last.nextOffset !== null) {
      notice("文件过大，暂不支持在线全文编辑。");
      return;
    }
    wsState.file = last;
    wsState.editDraft = full;
    wsState.editSummary = "";
    wsState.conflict = null;
    wsState.editMode = true;
    return;
  }
}

async function renderWorkspaces() {
  const content = $("#content");
  if (!wsState.drafts || wsState.draftRevision !== revision) {
    wsState.drafts = wsCloneConfigs();
    wsState.draftRevision = revision;
    wsState.creationDraft = structuredClone(
      config.workspaceCreation ?? { roles: [], owner: "", root: "" },
    );
  }
  await wsLoadData();
  wsPaint(content);
}
