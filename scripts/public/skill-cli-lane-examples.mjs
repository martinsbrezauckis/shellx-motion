import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describeRefusal, tokenizeCommand } from "./readme-command-tokenize.mjs";

const reference = readFileSync(new URL("../../skill/shellx-motion/references/cli.md", import.meta.url), "utf8");
const fence = /Lane options are not interchangeable between commands:\r?\n\r?\n```bash\r?\n([\s\S]*?)\r?\n```/.exec(reference);
assert.ok(fence, "Expected the curated CLI lane example fence");

// Join the documented continuations and inspect argv without invoking a shell or the CLI.
const commands = fence[1].replace(/\\\r?\n[ \t]*/g, " ").split(/\r?\n/).filter((line) => line.trim());
const argv = commands.map((command) => {
  const result = tokenizeCommand(command);
  assert.ok(result.ok, result.ok ? "" : `${command}: ${describeRefusal(command, result)}`);
  return result.argv;
});
assert.deepEqual(argv, [
  ["shellx-motion", "preview", "/path/to/package", "--lane", "browser", "--out", "/path/to/previews"],
  ["shellx-motion", "render", "/path/to/package", "--lane", "ffmpeg", "--frame-lane", "browser", "--out", "/path/to/output.mp4"],
  ["shellx-motion", "render", "/path/to/package", "--lane", "native", "--at-ms", "1500", "--out", "/path/to/still.png"]
]);
console.log("skill-cli-lane-examples: three installed CLI command vectors passed without execution");
