import { change } from "@absolutejs/changelog";

export default change({
  kind: "added",
  summary:
    "The newest models in the directory and their limits: Claude Fable 5.2, Sonnet 5.5 and Haiku 5.5, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra and GPT-6 Luna",
  symbols: ["MODEL_DIRECTORY", "MODEL_METADATA", "MODEL_REASONING"],
  detail:
    "Each provider's tiers move to its newest models: Claude Sonnet 5.5 (balanced) and Haiku 5.5 (fast) under Opus 5.5, and GPT-6.2 Astra (frontier), GPT-6.1 Terra (balanced) and GPT-6 Luna (fast), so `recommendModel` picks them. Fable 5.1, Sonnet 5, Haiku 4.5, GPT-6 Astra and the GPT-5.6 line are marked legacy. GPT-6.2 Astra and Sol take effort low to max (the API refuses `none`); GPT-6.1 Terra takes none to max. Checked against the providers' model and pricing pages on 2026-12-09.",
});
