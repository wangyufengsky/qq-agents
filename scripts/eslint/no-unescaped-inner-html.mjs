import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import baseline from "./inner-html-baseline.json" with { type: "json" };

const root = fileURLToPath(new URL("../../", import.meta.url));

function fingerprint(source, node) {
  const tokens = source.getTokens(node).map(({ type, value }) => [type, value]);
  return createHash("sha256").update(JSON.stringify(tokens)).digest("hex");
}

function memberName(node) {
  if (node.type !== "MemberExpression") return;
  if (!node.computed) return node.property.name;
  const { property } = node;
  if (property.type === "Literal") return property.value;
  if (property.type === "TemplateLiteral" && !property.expressions.length)
    return property.quasis[0].value.cooked;
}

function findVariable(source, identifier) {
  for (let scope = source.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
}

function constantValue(source, identifier) {
  const [definition] = findVariable(source, identifier)?.defs ?? [];
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier"
  )
    return definition.node.init;
}

// Bind escape calls to the existing encoders so a function merely named "esc"
// or "html" does not grant trust to its result.
const encoders = new Set([
  // The classic console, paper home, and garden workspace each use an
  // inline entity table, with different local names.
  "f16b38196217cba4b721bc32618bfa6e029aab1f69977b31cc3cb7c2223e8317",
  "6d34f315eabdb39d123ca6fb113c4c0457b7cd882d5fcdb61a93c6eda04b3008",
  "5fb555037499c4bc83cb6e683daafff015a5c5a16bf91c9e8057f237eb73e70e",
]);

function returnsEscapedHtml(source, callee, sharedEscape) {
  if (callee.type !== "Identifier") return false;
  const variable = findVariable(source, callee);
  if (sharedEscape && callee.name === "esc" && variable?.defs.length === 0)
    return true;
  const initializer = constantValue(source, callee);
  return initializer && encoders.has(fingerprint(source, initializer));
}

function safeValue(source, node, sharedEscape, seen = new Set()) {
  const safe = (value) => safeValue(source, value, sharedEscape, seen);
  switch (node.type) {
    case "Literal":
      return true;
    case "TemplateLiteral":
      return node.expressions.every(safe);
    case "BinaryExpression":
      return node.operator === "+" && safe(node.left) && safe(node.right);
    case "LogicalExpression":
      return safe(node.left) && safe(node.right);
    case "ConditionalExpression":
      return safe(node.consequent) && safe(node.alternate);
    case "Identifier": {
      const initializer = constantValue(source, node);
      return (
        initializer &&
        !seen.has(initializer) &&
        safeValue(
          source,
          initializer,
          sharedEscape,
          new Set([...seen, initializer]),
        )
      );
    }
    case "ChainExpression":
      return safe(node.expression);
    case "SequenceExpression":
      return safe(node.expressions.at(-1));
    case "CallExpression": {
      const { callee, arguments: args } = node;
      if (returnsEscapedHtml(source, callee, sharedEscape)) return true;
      if (memberName(callee) !== "join" || !args.every(safe)) return false;
      const list = callee.object;
      return (
        list.type === "ArrayExpression" &&
        list.elements.every((item) => item && safe(item))
      );
    }
    default:
      return false;
  }
}

export default {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: { sharedEscape: { type: "boolean" } },
        additionalProperties: false,
      },
    ],
    messages: {
      unsafe:
        "Escape dynamic values before assigning to innerHTML, or write plain text with textContent.",
    },
  },
  create(context) {
    const source = context.sourceCode;
    const file = relative(root, context.physicalFilename).split(sep).join("/");
    const pending = [...(baseline[file] ?? [])];
    const sharedEscape = context.options[0]?.sharedEscape ?? false;
    return {
      AssignmentExpression(node) {
        if (memberName(node.left) !== "innerHTML") return;
        if (safeValue(source, node.right, sharedEscape)) return;
        const index = pending.indexOf(fingerprint(source, node));
        if (index !== -1) pending.splice(index, 1);
        else context.report({ node: node.right, messageId: "unsafe" });
      },
    };
  },
};
