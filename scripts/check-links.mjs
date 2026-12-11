// Checks that every relative link in the repo's Markdown files points at a
// file or folder that exists. External links (http, mailto) and pure anchors
// are skipped: this guards the docs tree against renames, not the internet.
//
// Usage: node scripts/check-links.mjs

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";

const root = resolve(import.meta.dirname, "..");
const skipDirs = new Set([".git", "node_modules", "dist"]);

function markdownFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) out.push(...markdownFiles(join(dir, entry.name)));
    } else if (entry.name.endsWith(".md")) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

// Drop fenced code blocks and inline code so example links are not checked.
function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

const linkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const broken = [];
let checked = 0;

for (const file of markdownFiles(root)) {
  const text = stripCode(readFileSync(file, "utf8"));
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const path = decodeURIComponent(target.split("#")[0]);
    checked += 1;
    if (!existsSync(resolve(dirname(file), path))) {
      broken.push(`${relative(root, file)}: ${target}`);
    }
  }
}

if (broken.length > 0) {
  console.error(`Broken relative links (${broken.length}):`);
  for (const line of broken) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`Checked ${checked} relative links, all resolve.`);
