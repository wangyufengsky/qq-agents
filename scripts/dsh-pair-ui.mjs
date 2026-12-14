import fs from "node:fs";
import path from "node:path";

// Desktop mounts the official remoteConnection service but omits the browser's
// pairing panel. Keep this optional panel independent of the QQ agent presets.
function pairingPanel(require) {
  const { createElement: h, useState, useRef } = require("react");
  return {
    inject: ["slots", "remote"],
    apply(ctx) {
      if (!("dshDesktop" in globalThis)) return;
      ctx.inject(["remote.remoteConnection"], (scope) => {
        const remote = scope.remote.remoteConnection;
        function Panel() {
          const [value, setValue] = useState("");
          const [notice, setNotice] = useState("");
          const [busy, setBusy] = useState(false);
          const lock = useRef(false);
          const code = value.trim().toUpperCase();
          const valid = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(code);
          async function decide(event, decision) {
            if (!event.isTrusted || lock.current || !valid) return;
            lock.current = true;
            setBusy(true);
            setNotice("正在核对本机申请…");
            try {
              const signal = AbortSignal.timeout(8000);
              const list = await remote.pairingRequests(signal);
              const matches = list.ok
                ? list.value.requests.filter(
                    (row) =>
                      row.code === code &&
                      row.sourceIp === "127.0.0.1" &&
                      row.expiresInMs > 0 &&
                      /^http:\/\/127\.0\.0\.1:\d+$/.test(row.authority),
                  )
                : [];
              if (matches.length !== 1) {
                setNotice(
                  "未找到唯一匹配的本机申请，请检查配对码、有效期和当前账号权限。",
                );
                return;
              }
              const result = await remote.decidePairing(
                matches[0].id,
                decision,
                signal,
              );
              if (
                !result.ok ||
                result.value !== (decision === "allow" ? "approved" : "denied")
              )
                throw Error();
              setNotice(
                decision === "allow"
                  ? "已批准，请回到终端确认配对结果。"
                  : "已拒绝。",
              );
              setValue("");
            } catch {
              setNotice("无法确认结果，请检查终端状态。");
            } finally {
              lock.current = false;
              setBusy(false);
            }
          }
          const style = {
            padding: "8px 12px",
            border: "1px solid currentColor",
            borderRadius: 6,
          };
          return h(
            "section",
            { style: { padding: 24, maxWidth: 600, lineHeight: 1.65 } },
            h("h2", null, "QQ Agents 配对"),
            h(
              "p",
              null,
              "仅输入你在本机桥接终端发起的 8 位配对码。批准后，申请方将拥有此 DSH Host 的完整所有者权限。",
            ),
            h(
              "label",
              null,
              "配对码 ",
              h("input", {
                value,
                disabled: busy,
                autoComplete: "off",
                maxLength: 8,
                style,
                onChange: (e) => setValue(e.target.value),
              }),
            ),
            h(
              "div",
              { style: { display: "flex", gap: 12, marginTop: 16 } },
              ...["deny", "allow"].map((d) =>
                h(
                  "button",
                  {
                    key: d,
                    type: "button",
                    style,
                    disabled: !valid || busy,
                    onClick: (e) => decide(e, d),
                  },
                  d === "allow" ? "批准本机配对" : "拒绝",
                ),
              ),
            ),
            h("p", { role: "status" }, notice),
          );
        }
        scope.slots.inject("settings.section", () =>
          scope.slots.register(
            {
              name: "settings.section",
              id: "qq-agents-pairing",
              label: () => "QQ Agents 配对",
              order: 26,
            },
            Panel,
          ),
        );
      });
    },
  };
}

export function writePairingPanel(dir) {
  const name = "qq-agents-pairing";
  fs.mkdirSync(dir, { mode: 0o700 });
  const write = (file, data) =>
    fs.writeFileSync(path.join(dir, file), data, { mode: 0o600, flag: "wx" });
  write(
    "package.json",
    JSON.stringify(
      {
        name,
        version: "0.1.0",
        type: "module",
        main: "./index.js",
        exports: {
          ".": "./index.js",
          "./client": "./client.js",
          "./package.json": "./package.json",
        },
        dsh: {
          client: {
            platform: "web",
            inject: [
              "@deepseek-ai/dsh-client-ui-settings",
              "@deepseek-ai/dsh-client-remote-connection",
            ],
          },
          bundle: { patch: ["./cordis.patch.yml"] },
        },
      },
      null,
      2,
    ),
  );
  write(
    "cordis.patch.yml",
    JSON.stringify([{ insert: [{ id: "qq-agents-pairing-panel", name }] }]),
  );
  write(
    "index.js",
    'export const name="qq-agents-pairing"; export function apply() {}\n',
  );
  write(
    "client.js",
    `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:${pairingPanel.toString()}});\n`,
  );
}
if (import.meta.main) {
  const [flag, dir, ...extra] = process.argv.slice(2);
  if (flag !== "--out" || !dir || extra.length)
    throw Error("Expected --out <new-directory>");
  writePairingPanel(dir);
}
