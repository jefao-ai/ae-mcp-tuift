import { z } from "zod";

import { errorResult } from "../errors.js";
import { denyOperation, denyUnregisteredCategory, policySummary, readOnlyMode } from "../policy.js";
import { getOp, listOps, type Operation } from "../registry.js";
import { defineTool, jsonResult } from "./define-tool.js";

/**
 * Operations the current policy allows. The catalog must never advertise
 * something `ae_do` will refuse — a model that plans against a filtered-out
 * operation wastes a round trip and, worse, may conclude the server is broken
 * rather than restricted.
 */
function visibleOps(category?: string): Operation[] {
  return listOps(category).filter((op) => denyOperation(op) === null);
}

function visibleCategories(): string[] {
  const categories = new Set<string>();
  for (const op of visibleOps()) categories.add(op.category);
  return Array.from(categories).sort();
}

// Compact form for a category listing: one line per operation with its param
// signature. The full description and per-param docs come from { operation }.
// A category dump with full docs cost ~26k characters (layer) per call.
function firstSentence(text: string): string {
  const m = text.match(/^[\s\S]*?[.!?](\s|$)/);
  const one = (m ? m[0] : text).trim();
  return one.length > 160 ? one.slice(0, 157) + "..." : one;
}
function compactOp(op: Operation) {
  const sig = op.params.map((p) => `${p.name}${p.required ? "" : "?"}:${p.type}`).join(", ");
  return `${op.name}(${sig})${op.readOnly ? " [read]" : ""} - ${firstSentence(op.description)}`;
}

function describeOp(op: Operation) {
  return {
    name: op.name,
    description: op.description,
    readOnly: op.readOnly === true,
    // Changes the user's AE application configuration: runs only with
    // confirm: true, which the caller may pass only on the user's explicit
    // request. The injected `confirm` param carries the same contract.
    ...(op.appConfig ? { appConfig: true } : {}),
    params: op.params.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required ?? false,
      description: p.description,
      ...(p.nullable ? { nullable: true } : {}),
      ...(p.default !== undefined ? { default: p.default } : {}),
    })),
  };
}

export const catalogTool = defineTool({
  name: "ae_catalog",
  title: "Operation catalog",
  description:
    "Discover available atomic operations for ae_do. Without args: all categories with their " +
    "operation names. With a category: detailed params per operation. With an operation " +
    "(e.g. tuift.morph): the params of that one operation. Only operations this server will " +
    "actually execute are listed.",
  group: "operations",
  blockedInReadOnly: false,
  effect: "read",
  strictArgs: true,
  inputShape: {
    operation: z
      .string()
      .optional()
      .describe("One operation name (e.g. tuift.morph) to get only its description and params."),
    category: z
      .string()
      .optional()
      .describe(
        "Filter by category. Omit to list all categories with operation counts, then drill into a specific category.",
      ),
  },
  handler: async (args, _transport) => {
    if (args.operation) {
      const op = getOp(args.operation);
      if (!op || denyOperation(op) !== null) {
        const known = visibleOps().map((o) => o.name);
        const asked = args.operation!;
        const close = known.filter(
          (n) => n.startsWith(asked.split(".")[0] + ".") || n.includes(asked),
        );
        return errorResult(
          op ? "FORBIDDEN" : "UNKNOWN_OPERATION",
          op
            ? `operation '${args.operation}' is blocked by the current policy (${policySummary()})`
            : `no operation named '${args.operation}'`,
          {
            details: { operation: args.operation },
            hint: close.length
              ? `Did you mean: ${close.slice(0, 12).join(", ")}`
              : "Call ae_catalog without args to list categories and operation names.",
          },
        );
      }
      return jsonResult({
        category: op.category,
        operations: [describeOp(op)],
      });
    }
    if (!args.category) {
      const summary = visibleCategories().map((c) => ({
        category: c,
        operationCount: visibleOps(c).length,
        operations: visibleOps(c).map((op) => op.name),
      }));
      return jsonResult({
        categories: summary,
        totalOperations: visibleOps().length,
        policy: policySummary(),
        undo: "every ae_do call runs in ONE automatic undo group — a single Ctrl+Z / project.undo reverts the whole call (batch.run included); never open an undo group yourself. undo/redo itself (project.undo, command.execute 16/2035) is the exception: it runs outside the group, so call it alone, never inside batch.run",
        ...(readOnlyMode()
          ? {
              note: "AE_MCP_READONLY=1 — only operations that cannot modify the project are listed.",
            }
          : {}),
      });
    }
    const ops = visibleOps(args.category);
    if (ops.length === 0) {
      const available = visibleCategories();
      const withheld = denyUnregisteredCategory(args.category);
      if (withheld) {
        return errorResult("FORBIDDEN", withheld.message, {
          details: { category: args.category, availableCategories: available },
          hint: withheld.hint,
        });
      }
      const hiddenByPolicy = listOps(args.category).length > 0;
      return errorResult(
        hiddenByPolicy ? "FORBIDDEN" : "UNKNOWN_CATEGORY",
        hiddenByPolicy
          ? `category '${args.category}' exists but every operation in it is blocked by the current policy (${policySummary()})`
          : `no operations in category '${args.category}'`,
        {
          details: { category: args.category, availableCategories: available },
          hint: `Available categories: ${available.join(", ")}`,
        },
      );
    }
    return jsonResult({
      category: args.category,
      operations: ops.map(compactOp),
      hint: "Compact list. ae_catalog({ operation }) gives one operation's full docs; call it only when a param is unclear.",
    });
  },
});
