import assert from "node:assert/strict";
import test from "node:test";
import { ESLint } from "eslint";

const eslint = new ESLint();
const rule = "qq/no-unescaped-inner-html";
const historicFile = "public/people-ui.js";

async function unsafeWrites(code, filePath = historicFile) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter(({ ruleId }) => ruleId === rule);
}

test("public scripts accept static markup and explicitly escaped values through composition", async () => {
  const source = [
    'element.innerHTML = "<p>固定文本</p>";',
    'element["innerHTML"] = "<p>" + esc(value) + "</p>";',
    'const safe = visible ? `<p>${esc(value)}</p>` : "";',
    "element.innerHTML = safe;",
    'element.innerHTML += ["<li>", esc(value), "</li>"].join("");',
  ];
  assert.deepEqual(await unsafeWrites(source.join("\n")), []);
  const panel = [
    `const escapeText = (s) =>
      String(s ?? "").replace(/[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", })[c],
      );`,
    'element.innerHTML = "<p>" + escapeText(value) + "</p>";',
  ];
  assert.deepEqual(
    await unsafeWrites(panel.join("\n"), "public/home-space/new-panel.mjs"),
    [],
  );
});

test("public scripts reject raw assignments, concatenation, nested templates and a shadowed escape", async () => {
  const source = [
    "element.innerHTML = value;",
    'element["innerHTML"] += "<p>" + value;',
    'element.innerHTML = active ? esc(value) : `<p>${enabled ? `${value}` : "空"}</p>`;',
    'const unescaped = values.map((value) => `<li>${value}</li>`).join("");',
    "element.innerHTML = unescaped;",
    "function render(esc) { element.innerHTML = esc(value); }",
    "element[`innerHTML`] = value;",
  ];
  assert.deepEqual(
    (await unsafeWrites(source.join("\n"))).map(({ line }) => line),
    [1, 2, 3, 5, 6, 7],
  );
});

test("a legacy assignment registers one use in its original file", async () => {
  const sameAssignment =
    "drawer . innerHTML = personDetail( /* existing */ c );";
  const added = "drawer.innerHTML = personDetail(c);";
  const modified = "drawer.innerHTML = personDetail(c) + extra;";
  assert.deepEqual(await unsafeWrites(sameAssignment), []);
  assert.deepEqual(
    (await unsafeWrites([sameAssignment, added, modified].join("\n"))).map(
      ({ line }) => line,
    ),
    [2, 3],
  );
  assert.equal(
    (await unsafeWrites(sameAssignment, "public/home-space/new-panel.mjs"))
      .length,
    1,
  );
});

test("a custom map can ignore its escaped mapper and return unescaped HTML", async () => {
  const source = [
    "const items = { map() { return [value]; } };",
    'element.innerHTML = items.map((item) => esc(item)).join("");',
  ];
  assert.equal((await unsafeWrites(source.join("\n"))).length, 1);
});
