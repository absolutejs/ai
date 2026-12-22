import { UiCardValidationError } from "./ui/uiCards";
import type {
  AIToolDefinition,
  AIToolMap,
  AIToolOutput,
  AIToolApproval,
} from "../../types/ai";
import { SpendBlocked } from "@absolutejs/billing/spend";

type Call = { name: string; input: unknown; id: string };
type Result = { output: AIToolOutput; ok: boolean };
const check = (s: string) =>
  typeof s === "string" && s.length <= 512 && s.trim() && !s.includes("\0");
function canonical(value: unknown, depth = 0): string {
  if (depth > 48) throw Error("Tool input too deep");
  if (Array.isArray(value))
    return "[" + value.map((v) => canonical(v, depth + 1)).join(",") + "]";
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(obj[k], depth + 1))
        .join(",") +
      "}"
    );
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    Number.isFinite(value)
  )
    return JSON.stringify(value);
  throw Error("Invalid tool input");
}
export function validateTools(tools: AIToolMap = {}) {
  for (const t of Object.values(tools)) {
    if (
      !t ||
      typeof t.handler !== "function" ||
      !(
        t.execution === "read-only" ||
        (t.execution === "side-effect" &&
          typeof t.authorize === "function" &&
          typeof t.ledger?.execute === "function" &&
          t.ledger.durable === true)
      )
    )
      throw Error(
        "Declare tool execution and provide a durable ledger for side effects",
      );
  }
}
export class ToolRun {
  private seen = new Map<
    string,
    {
      fingerprint: string;
      approval?: AIToolApproval;
      tool?: AIToolDefinition;
      result?: Result;
    }
  >();
  private effects = new Map<string, string>();
  private grants = new Map<string, string>();
  constructor(
    private tools: AIToolMap = {},
    private signal?: AbortSignal,
  ) {
    validateTools(tools);
  }
  async prepare(calls: Call[]) {
    if (calls.length > 128) throw Error("Too many tool calls");
    for (const call of calls) {
      if (!check(call.id) || !check(call.name))
        throw Error("Invalid tool identity");
      const fingerprint = canonical([
        call.name,
        call.input === undefined ? {} : call.input,
      ]);
      if (fingerprint.length > 1048576) throw Error("Tool input too large");
      const old = this.seen.get(call.id);
      if (old && old.fingerprint !== fingerprint)
        throw Error("Conflicting tool call ID");
      if (!old) {
        const tool = Object.hasOwn(this.tools, call.name)
          ? this.tools[call.name]
          : undefined;
        if (tool) validateTools({ tool });
        this.seen.set(call.id, {
          fingerprint,
          tool: tool ? { ...tool } : undefined,
        });
      }
    }
    for (const call of calls) {
      this.signal?.throwIfAborted();
      const item = this.seen.get(call.id)!;
      if (item.tool?.execution !== "side-effect" || item.approval) continue;
      let a: AIToolApproval;
      try {
        a = await item.tool.authorize({
          name: call.name,
          callId: call.id,
          input: structuredClone(call.input === undefined ? {} : call.input),
          signal: this.signal,
        });
      } catch {
        throw Error("Tool authorization denied");
      }
      if (
        !a ||
        ![a.tenant, a.account, a.businessKey, a.authorizationId].every(check) ||
        !Number.isSafeInteger(a.expiresAt) ||
        a.expiresAt <= Date.now()
      )
        throw Error("Invalid tool authorization");
      const key = canonical([a.tenant, a.account, a.businessKey]);
      const grant = canonical([a.tenant, a.account, a.authorizationId]);
      if (this.grants.has(grant) && this.grants.get(grant) !== key)
        throw Error("Conflicting tool authorization");
      this.grants.set(grant, key);
      const prior = this.effects.get(key);
      if (prior && prior !== item.fingerprint)
        throw Error("Conflicting tool business key");
      this.effects.set(key, item.fingerprint);
      item.approval = { ...a };
    }
  }
  async execute(call: Call): Promise<Result> {
    this.signal?.throwIfAborted();
    const item = this.seen.get(call.id);
    if (
      !item ||
      item.fingerprint !==
        canonical([call.name, call.input === undefined ? {} : call.input])
    )
      throw Error("Tool request changed");
    if (item.result) return structuredClone(item.result);
    const t = item.tool;
    if (!t) return { ok: false, output: "Error: unknown tool" };
    const input = structuredClone(call.input === undefined ? {} : call.input);
    try {
      const output =
        t.execution === "side-effect"
          ? await t.ledger.execute(
              {
                approval: item.approval!,
                name: call.name,
                fingerprint: item.fingerprint,
                signal: this.signal,
              },
              async (key) => {
                this.signal?.throwIfAborted();
                return t.handler(input, {
                  signal: this.signal,
                  idempotencyKey: key,
                });
              },
            )
          : await t.handler(input, { signal: this.signal });
      this.signal?.throwIfAborted();
      item.result = { output: structuredClone(output), ok: true };
    } catch (error) {
      if (error instanceof SpendBlocked) throw error;
      this.signal?.throwIfAborted();
      if (t.execution === "side-effect")
        throw Error("Tool outcome requires review");
      item.result = {
        ok: false,
        output:
          error instanceof UiCardValidationError
            ? "UI card was not rendered. Correct the input to match the schema."
            : "Error: tool failed",
      };
    }
    return structuredClone(item.result);
  }
}
