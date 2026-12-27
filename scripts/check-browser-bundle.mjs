// The browser entry points must never pull in server-only modules. Follows every
// relative import from the browser, react and *-client entries and fails on `ws` or `node:`.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve("dist");
const entries = ["browser.js", "react.js", "openai-client.js", "deepgram-client.js", "fake-client.js"];
const seen = new Set();
const stack = entries.map((e) => resolve(root, e));
const offenders = [];
while (stack.length) {
  const file = stack.pop();
  if (seen.has(file) || !existsSync(file)) continue;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/from\s+"([^"]+)"/g)) {
    const spec = match[1];
    if (spec === "ws" || spec.startsWith("node:")) offenders.push(`${file.replace(root, "dist")} → ${spec}`);
    else if (spec.startsWith(".")) stack.push(resolve(dirname(file), spec));
  }
}
if (offenders.length) {
  console.error("Server-only code reached a browser entry:\n  " + offenders.join("\n  "));
  process.exit(1);
}
console.log(`browser bundle ok (${seen.size} modules, no ws or node:)`);
