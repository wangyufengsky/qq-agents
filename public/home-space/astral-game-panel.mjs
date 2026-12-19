import { element } from "./astral-map.mjs";

function button(label, click) {
  const node = element("button", { type: "button" }, label);
  node.onclick = click;
  return node;
}

async function request(data, command) {
  const token = data.authorizedToken();
  if (!token) throw Error("AUTH");
  const body = JSON.stringify({
    ...command,
    ...(command.operation !== "read" && { requestId: crypto.randomUUID() }),
  });
  const send = () =>
    fetch("/api/gaia/astral-game", {
      method: "POST",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body,
    });
  // A lost response may follow a committed move. Retry the exact envelope.
  const response = await send().catch(send);
  if (response.status === 401 || response.status === 403) data.hideAccess();
  if (!response.ok || token !== data.authorizedToken())
    throw Error("UNAVAILABLE");
  const result = await response.json();
  if (result.status === "pending") throw Error("GAIA_BACKLOG_PENDING");
  return result;
}

function openGame(data, id, trigger) {
  const dialog = element("dialog", {
    class: "astral-dialog astral-hunt",
    "aria-label": "展厅寻宝",
  });
  const title = element("h2", {}, "展厅寻宝");
  const status = element("p", { role: "status" }, "正在打开…");
  const body = element("div", { class: "astral-game" });
  const footer = element("div", { class: "astral-actions" });
  const back = button("回到展厅", () => dialog.close());
  footer.append(back);
  dialog.append(title, status, body, footer);
  trigger.closest("#astral-home").append(dialog);
  const panel = trigger.closest(".astral-games");
  dialog.onclose = async () => {
    dialog.remove();
    await data.refresh({ afterWrite: true });
    if (
      document.activeElement === document.body ||
      document.activeElement === trigger
    )
      Array.from(panel.querySelectorAll("[data-game-id]"))
        .find((node) => node.dataset.gameId === id)
        ?.focus();
  };
  dialog.showModal();
  let busy = false;
  async function move(operation, params = {}) {
    if (busy) return;
    busy = true;
    body.inert = true;
    try {
      const command = (op, extra = {}) =>
        request(data, { gameId: id, operation: op, ...extra });
      let result = await command(operation, params);
      if (!result.game) {
        const { game } = await command("read");
        result = { ...result, game };
      }
      if (
        operation === "read" &&
        result.game.status === "active" &&
        result.game.progress.state === "new"
      ) {
        result = await command("start", {
          gameVersion: result.game.gameVersion,
        });
        if (!result.game) result = await command("read");
      }
      if (dialog.open) draw(result.game, result.feedback, result.wrongPuzzleId);
    } catch {
      status.textContent = "暂时没能打开，稍后再来看看吧。";
    } finally {
      busy = false;
      body.inert = false;
    }
  }
  function draw(game, message, wrongPuzzleId) {
    title.textContent = game.title;
    status.textContent =
      game.feedback ||
      message ||
      game.description ||
      "四处看看，寻找藏起来的线索吧。";
    body.replaceChildren();
    footer.replaceChildren(back);
    if (game.status !== "active") return;
    const play = (op, values) =>
      move(op, { gameVersion: game.gameVersion, runId: game.runId, ...values });
    const reset = button("重玩一局", () => play("reset"));
    footer.prepend(reset);
    if (game.ending) {
      body.append(element("h3", {}, "解开啦！🎉 " + game.ending));
      return;
    }
    if (game.progress.state === "stale") {
      return;
    }
    body.append(
      element(
        "h3",
        {},
        "寻找线索 · " + game.progress.found + " / " + game.clueCount,
      ),
    );
    for (const clue of game.clues) {
      const row = element("div", { class: "astral-actions" });
      if (clue.text)
        row.append(element("p", {}, clue.label + " · " + clue.text));
      else
        row.append(
          button("查看线索 · " + clue.label, () =>
            play("inspect", { clueId: clue.id }),
          ),
          element("span", {}, clue.locationHint ?? ""),
        );
      body.append(row);
    }
    for (const puzzle of game.puzzles) {
      body.append(
        element("h3", {}, puzzle.prompt + (puzzle.solved ? " · 已解开" : "")),
      );
      if (puzzle.solved) continue;
      const solve = (answer) => play("solve", { puzzleId: puzzle.id, answer });
      const row = element("div", { class: "astral-actions" });
      if (puzzle.choices)
        for (const choice of puzzle.choices)
          row.append(button(choice, () => solve(choice)));
      else {
        const input = element("input", {
          "aria-label": "谜底",
          maxlength: "120",
          placeholder: "写下你的猜想",
        });
        const submit = () => {
          if (input.value.trim()) solve(input.value.trim());
        };
        input.onkeydown = (e) => {
          if (e.key === "Enter" && !e.isComposing) submit();
        };
        row.append(input, button("试试看", submit));
      }
      body.append(row);
      if (puzzle.hint && puzzle.id === wrongPuzzleId)
        body.append(element("p", {}, "小提示 · " + puzzle.hint));
    }
  }
  void move("read");
}

export function updateGamePanel(panel, games, data) {
  const admin = Boolean(data.authorizedToken());
  const visible = games.filter(
    (g) => admin || (!g.unavailable && g.status === "active"),
  );
  const key = JSON.stringify([admin, visible]);
  if (panel.gameKey === key) return;
  panel.gameKey = key;
  panel.hidden = !visible.length;
  panel.replaceChildren(element("h3", {}, "展厅玩法"));
  for (const game of visible) {
    const active = game.status === "active";
    const row = element("div", { class: "astral-actions" });
    const text = element(
      "p",
      {},
      game.title +
        (game.progress
          ? " · 已解 " + game.progress.solved + " / " + game.puzzleCount
          : ""),
    );
    panel.append(text, row);
    if (active && !game.unavailable) {
      const enter = button(
        game.progress.state === "new"
          ? "进入游玩"
          : game.progress.state === "stale"
            ? "有新版 · 重开一局"
            : game.progress.state === "solved"
              ? "查看结局"
              : "接着玩",
        (e) => openGame(data, game.id, e.currentTarget),
      );
      enter.dataset.gameId = game.id;
      row.append(enter);
    }
    if (admin)
      row.append(
        button(active ? "暂时停用" : "恢复开放", async (e) => {
          const trigger = e.currentTarget;
          trigger.disabled = true;
          try {
            await request(data, {
              gameId: game.id,
              operation: active ? "disable" : "enable",
            });
            await data.refresh({ afterWrite: true });
          } catch {
            text.textContent = game.title + " · 稍后再试";
          } finally {
            trigger.disabled = false;
          }
        }),
      );
  }
}
