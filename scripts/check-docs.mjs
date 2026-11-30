import console from 'node:console';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const DOCS = join(ROOT, 'docs');
const errors = [];

function fail(file, message) {
  errors.push(`${relative(ROOT, file)}: ${message}`);
}

function walk(directory) {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

// The id GitHub and the Pages build (kramdown's GFM parser) give a heading: word
// characters, underscores among them, hyphens and spaces survive.
function slug(text) {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/[`*~]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\-_ ]/gu, '')
    .replace(/ /g, '-');
}

function anchors(file, text) {
  const result = new Set();
  const counts = new Map();
  let fence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = slug(match[1]);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    result.add(count === 0 ? base : `${base}-${count}`);
  }
  return result;
}

const markdownFiles = [join(ROOT, 'README.md'), ...walk(DOCS).filter((path) => path.endsWith('.md'))];
const anchorMap = new Map();
const contents = new Map();
for (const file of markdownFiles) {
  // A Windows checkout (core.autocrlf) has CRLF line ends; the checks read LF.
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  contents.set(file, text);
  anchorMap.set(file, anchors(file, text));

  if (file !== join(ROOT, 'README.md')) {
    if (!text.startsWith('---\n')) {
      fail(file, 'missing YAML front matter');
    } else {
      const end = text.indexOf('\n---\n', 4);
      const matter = end > 0 ? text.slice(4, end) : '';
      if (end < 0 || !/^title:\s*\S+/m.test(matter)) fail(file, 'front matter needs a title');
      if (end < 0 || !/^nav_order:\s*\d+$/m.test(matter)) fail(file, 'front matter needs a numeric nav_order');
    }
  }

  let raw = false;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // A section number is a link, so the anchor check above can follow it. A
    // bare one is left over from the old single README and leads nowhere; a law
    // (`§ 312j BGB`) or a specification's section (`Core § 4`) is not one.
    for (const match of line.matchAll(/(?<!\[)(?<!Core )§\s?(\d+(?:\.\d+)*[a-z]?)(?![\w.])(?!\s+[A-Z]{2,})/g)) {
      fail(file, `line ${index + 1}: section reference "${match[0]}" is not a link; link the page or section it means`);
    }
    if (/\{%\s*raw\s*%\}/.test(line)) raw = true;
    if (/\{%\s*endraw\s*%\}/.test(line)) {
      raw = false;
      continue;
    }
    if (!raw && line.includes('{{')) {
      fail(file, `line ${index + 1}: wrap Liquid-style placeholders in <!-- {% raw %} --> / <!-- {% endraw %} -->`);
    }
  }
  if (raw) fail(file, 'unclosed Liquid raw block');
}

function checkTarget(source, target, kind) {
  // A target that is only `#anchor` goes on to the anchor check below.
  if (!target || /^(?:https?:|mailto:|tel:|data:|\/)/.test(target) || target.includes('{{')) return;
  const clean = target.replace(/^<|>$/g, '');
  const [pathPart, hash] = clean.split('#');
  if (!pathPart) {
    if (hash && !anchorMap.get(source)?.has(hash)) fail(source, `local anchor #${hash} not found`);
    return;
  }
  const resolved = resolve(dirname(source), decodeURIComponent(pathPart));
  if (!existsSync(resolved)) {
    fail(source, `${kind} target does not exist: ${target}`);
    return;
  }
  if (hash && resolved.endsWith('.md') && !anchorMap.get(resolved)?.has(hash)) {
    fail(source, `anchor #${hash} not found in ${relative(ROOT, resolved)}`);
  }
}

for (const [file, text] of contents) {
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
    checkTarget(file, match[1], 'Markdown link');
  }
  for (const match of text.matchAll(/(?:src|href)="([^"]+)"/g)) {
    checkTarget(file, match[1], 'HTML link');
  }
  for (const match of text.matchAll(/(?:AGENTS\.md|CLAUDE\.md|docs\/superpowers|security-history)/gi)) {
    fail(file, `internal or instance-specific reference: ${match[0]}`);
  }
}

const inventoryFile = join(ROOT, 'scripts/screenshots.txt');
const inventory = readFileSync(inventoryFile, 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
if (new Set(inventory).size !== inventory.length) fail(inventoryFile, 'duplicate screenshot name');

const screenshotDir = join(DOCS, 'assets/screenshots');
const actual = existsSync(screenshotDir)
  ? readdirSync(screenshotDir).filter((name) => name.endsWith('.png')).map((name) => name.slice(0, -4))
  : [];
for (const name of inventory) {
  if (!actual.includes(name)) fail(inventoryFile, `missing screenshot docs/assets/screenshots/${name}.png`);
  if (![...contents.values()].some((text) => text.includes(name))) {
    fail(inventoryFile, `screenshot is not referenced by the README or docs: ${name}`);
  }
}
for (const name of actual) {
  if (!inventory.includes(name)) fail(screenshotDir, `screenshot is not listed in scripts/screenshots.txt: ${name}.png`);
}

if (errors.length > 0) {
  console.error(`Documentation checks failed (${errors.length}):`);
  for (const error of errors) console.error(`  ${error}`);
  process.exitCode = 1;
} else {
  console.log(`Documentation checks passed: ${markdownFiles.length - 1} pages, ${inventory.length} screenshots, local links and anchors.`);
}
