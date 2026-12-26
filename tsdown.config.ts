import { defineConfig } from "tsdown";

export default defineConfig({
  // Keys match the package.json `exports` map; `openaiClient` → dist/openai-client.js.
  entry: {
    index: "src/index.ts",
    server: "src/server.ts",
    browser: "src/browser/index.ts",
    react: "src/react.ts",
    openai: "src/adapters/openai.ts",
    openaiClient: "src/adapters/openai-client.ts",
    deepgram: "src/adapters/deepgram.ts",
    deepgramClient: "src/adapters/deepgram-client.ts",
    fake: "src/adapters/fake.ts",
    fakeClient: "src/adapters/fake-client.ts"
  },
  format: "esm",
  platform: "neutral",
  dts: true,
  external: [/^ws$/, /^react$/, /^node:/]
});
