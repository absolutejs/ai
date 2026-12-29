// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/ai", name: "generateAIWithTools" },
  { from: "@absolutejs/ai", name: "streamAIWithTools" },
];
function inspect(input, { absent, unknown }) {
  function tools(r, c) {
    r.text("model");
    r.limit("maxTurns");
    r.limit("maxTokens");
    r.limit("maxTokensCeiling");
    r.limit("maxRetries", 0);
    if (!r.object("tools")) return;
    const rows = c.members?.("tools", "registry");
    if (!rows) {
      r.pending.add("tool names");
      return;
    }
    const names = new Set(rows.map((x) => x.name));
    if (names.size !== rows.length) r.errors.add("Duplicate tool registration");
    if (names.has("") || rows.some((x) => !x.name?.trim()))
      r.errors.add("Name each tool");
    if (c.name !== "streamAIWithTools") return;
    function selected(v) {
      if (v === unknown) r.pending.add("tool selection");
      else if (typeof v !== "string" || !names.has(v))
        r.errors.add("Select a registered tool");
    }
    const choice = r.get("toolChoice");
    if (c.objectLiteral?.("toolChoice")) selected(r.get("toolChoice.name"));
    else if (choice === unknown) r.pending.add("toolChoice");
    else if (
      choice !== absent &&
      choice !== "none" &&
      choice !== "auto" &&
      choice !== "required"
    )
      r.errors.add("Invalid tool choice");
    if (choice === "required" && !names.size)
      r.errors.add("Register a tool for required selection");
    for (const key of ["stopAfterTools", "stopAfterToolTurn"]) {
      if (r.get(key) === absent) continue;
      const list = c.members?.(key, "list");
      if (!list && r.get(key) === unknown) r.pending.add(key);
      else if (!list) r.errors.add("Supply a list for " + key);
      for (const item of list ?? []) selected(item.literal("$self"));
    }
  }
  tools(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "ai diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
