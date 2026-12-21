import { installSyntheticSpendForTests } from "@absolutejs/billing/spend";
await installSyntheticSpendForTests({
  kind: "synthetic",
  maxMicros: 0,
  allow: () => true,
});
