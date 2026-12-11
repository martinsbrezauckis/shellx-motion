import { readFileSync } from "node:fs";
import { renderMarkdown, resolveIndexedDocumentationLink } from "../../packages/debug-server/workbench/markdown.js";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json"));
const repository = new URL(manifest.repository.url).pathname.replace(/\.git$/, "");
const sourceTree = `https://github.com${repository}/blob/main`;
const schemaUrl = `https://raw.githubusercontent.com${repository}/refs/heads/main/schemas/debug.json`;
const schema = JSON.parse(read("schemas/debug.json"));
const pages = JSON.parse(read("docs/public/index.json")).sections.flatMap((section) => section.pages);
const timelineGuides = ["checkpoint-storyboard.md", "timeline-relations.md", "timeline-relation-actions.md"];

function renderedPage(file) {
  const page = pages.find((candidate) => candidate.file === file);
  const visiblePages = page.audience === "agent" ? pages : pages.filter((candidate) => candidate.audience !== "agent");
  return renderMarkdown(read(`docs/public/${file}`), {
    documentationLinkResolver: (href) => resolveIndexedDocumentationLink(href, {
      currentPageId: page.id,
      pages: visiblePages
    })
  });
}

const errors = [];
for (const [file, guides] of [
  ["DEBUG_API.md", ["cli.md", "output-ownership.md", ...timelineGuides]],
  ["RENDERING_SAMPLES.md", timelineGuides]
]) {
  const html = renderedPage(file);
  for (const guide of guides) {
    const path = `skill/shellx-motion/references/${guide}`;
    read(path);
    if (!html.includes(`href="${sourceTree}/${path}"`)) errors.push(`${file} cannot open ${path}`);
  }
}

const reference = read("docs/public/DEBUG_API_COMMANDS.md");
const referenceHtml = renderedPage("DEBUG_API_COMMANDS.md");
for (const [, pointer, index, commandJson] of reference.matchAll(
  /Canonical JSON Pointer: \[schemas\/debug\.json#(\/contracts\/(\d+)\/argsSchema)\]\([^)]+\) \(command ("[^"]+")\)\./g
)) {
  const command = JSON.parse(commandJson);
  if (schema.contracts[index]?.command !== command || !referenceHtml.includes(`href="${schemaUrl}#${pointer}"`)) {
    errors.push(`${command} has no navigable canonical schema reference`);
  }
}

const manual = read("docs/public/site/manual/motion/index.html");
const articles = [...manual.matchAll(/<article\b[^>]*\bid="motion\.command\.([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)];
const articlesByCommand = new Map(articles.map(([, command, body]) => [command, body]));
for (const { command } of schema.contracts) {
  const anchor = command.replaceAll(".", "").toLowerCase();
  const href = `${sourceTree}/docs/public/DEBUG_API_COMMANDS.md#${anchor}`;
  if (!reference.includes(`### \`${command}\`\n`) || !articlesByCommand.get(command)?.includes(`href="${href}"`)) {
    errors.push(`web manual ${command} has no link to its complete command reference`);
  }
}

if (errors.length) {
  console.error(`documentation-contract-links: FAIL — ${errors.length} missing or invalid rendered links\n${errors.slice(0, 15).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`documentation-contract-links: Workbench guides, schema pointers, and ${articles.length} web command links passed`);
}
