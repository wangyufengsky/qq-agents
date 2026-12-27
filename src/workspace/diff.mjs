// @ts-check

/** @param {string} text @returns {string[]} */
function splitLines(text) {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

/**
 * Bounded LCS-based edit script for small/medium files.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Array<{type: "equal" | "del" | "add", line: string}>}
 */
function lcsOps(a, b) {
  const n = a.length;
  const m = b.length;
  const cols = m + 1;
  // Use Int32Array to keep DP memory compact.
  const dp = new Int32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }
  /** @type {Array<{type: "equal" | "del" | "add", line: string}>} */
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", line: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      ops.push({ type: "del", line: a[i] });
      i++;
    } else {
      ops.push({ type: "add", line: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: "del", line: a[i++] });
  while (j < m) ops.push({ type: "add", line: b[j++] });
  return ops;
}

/**
 * Pure-JS bounded unified diff. Uses exact LCS when the middle region fits in
 * 400,000 cells, and falls back to a single prefix/suffix hunk otherwise so
 * large files never block the event loop or exhaust memory.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{maxChars?: number, contextLines?: number}} [options]
 * @returns {string}
 */
export function unifiedDiff(
  beforeText,
  afterText,
  { maxChars = 16000, contextLines = 3 } = {},
) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++;
  if (prefix === a.length && prefix === b.length) return "";

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  /** @type {Array<{type: "equal" | "del" | "add", line: string}>} */
  const ops = [];
  for (let k = 0; k < prefix; k++) ops.push({ type: "equal", line: a[k] });
  if (midA.length * midB.length <= 400_000) {
    for (const op of lcsOps(midA, midB)) ops.push(op);
  } else {
    for (const line of midA) ops.push({ type: "del", line });
    for (const line of midB) ops.push({ type: "add", line });
  }
  for (let k = a.length - suffix; k < a.length; k++)
    ops.push({ type: "equal", line: a[k] });

  /** @type {number[]} */
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== "equal") changeIndices.push(idx);
  }
  if (!changeIndices.length) return "";

  // Group nearby changes into hunks separated by more than 2 * contextLines equals.
  /** @type {Array<[number, number]>} */
  const ranges = [];
  let start = Math.max(0, changeIndices[0] - contextLines);
  let end = Math.min(ops.length - 1, changeIndices[0] + contextLines);
  for (let k = 1; k < changeIndices.length; k++) {
    const idx = changeIndices[k];
    const nextStart = Math.max(0, idx - contextLines);
    if (nextStart <= end + 1) {
      end = Math.min(ops.length - 1, idx + contextLines);
    } else {
      ranges.push([start, end]);
      start = nextStart;
      end = Math.min(ops.length - 1, idx + contextLines);
    }
  }
  ranges.push([start, end]);

  /** @type {string[]} */
  const out = [];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const [rStart, rEnd] of ranges) {
    while (cursor < rStart) {
      const t = ops[cursor].type;
      if (t === "equal") {
        oldLine++;
        newLine++;
      } else if (t === "del") oldLine++;
      else newLine++;
      cursor++;
    }
    const hunkOldStart = oldLine;
    const hunkNewStart = newLine;
    let hunkOldLen = 0;
    let hunkNewLen = 0;
    /** @type {string[]} */
    const body = [];
    for (let idx = rStart; idx <= rEnd; idx++) {
      const op = ops[idx];
      if (op.type === "equal") {
        body.push(" " + op.line);
        hunkOldLen++;
        hunkNewLen++;
        oldLine++;
        newLine++;
      } else if (op.type === "del") {
        body.push("-" + op.line);
        hunkOldLen++;
        oldLine++;
      } else {
        body.push("+" + op.line);
        hunkNewLen++;
        newLine++;
      }
    }
    cursor = rEnd + 1;
    out.push(
      `@@ -${hunkOldStart},${hunkOldLen} +${hunkNewStart},${hunkNewLen} @@`,
    );
    for (const line of body) out.push(line);
  }

  const text = out.join("\n");
  if (text.length <= maxChars) return text;
  const suffixMsg = "\n... [diff truncated]";
  return text.slice(0, Math.max(0, maxChars - suffixMsg.length)) + suffixMsg;
}
