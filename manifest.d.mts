export declare const manifest: {
  contract: 2;
  identity: {
    name: "@absolutejs/ai";
    category: string;
    tagline: string;
    description: string;
    docsUrl: string;
  };
  discovery: { intents: string[]; keywords: string[] };
  integration: { mode: "code-first"; description: string };
  settings: { type: "object"; properties: Record<string, never> };
  slots: Record<
    "provider" | "credentials",
    {
      configPath: "$self";
      contract: string;
      description: string;
      required: false;
      known: string[];
    }
  >;
  wiring: [];
  requires: { peers: { name: string; range: string }[] };
};
