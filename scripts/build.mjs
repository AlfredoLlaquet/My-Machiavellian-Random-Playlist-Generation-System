import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { minify } from "terser";
import { buildCores } from './cores.mjs';

const root = new URL("../", import.meta.url);
const output = new URL("installers/", root);
const args = process.argv.slice(2);
if (args.length && !(args.length === 1 && args[0] === "--check")) {
  throw new Error("Usage: node scripts/build.mjs [--check]");
}
const check = args.includes("--check");
const tools = JSON.parse(await readFile(new URL("tools.json", root), "utf8"));
const template = await readFile(new URL("scripts/installer.html", root), "utf8");

function html(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function bookmarkURL(code) {
  // These five punctuation marks can stay literal in an opaque javascript: URL.
  // Keep percent signs, fragment/query delimiters, ampersands and whitespace encoded.
  const encoded = encodeURIComponent(code).replace(/%(?:3A|2F|3B|3D|2C)/g, decodeURIComponent);
  return "javascript:" + encoded;
}

async function render(tool) {
  const source = await readFile(new URL("src/" + tool.id + ".js", root), "utf8");
  const { code } = await minify("void function () {\n" + source + "\n}();", {
    ecma: 2020,
    compress: false,
    mangle: true,
    format: { ascii_only: true, comments: false },
  });
  if (!code) throw new Error("No bookmarklet code generated for " + tool.name);
  const url = bookmarkURL(code);
  // Keep links within the default Firefox Places limit, including the scheme.
  if (url.length > 65536) throw new Error(tool.name + ": bookmark URL has " + url.length + " characters");
  const replacements = {
    ID: html(tool.id),
    NAME: html(tool.name),
    SITE: tool.host === "music.youtube.com" ? "YouTube Music" : "YouTube",
    HOST: html(tool.host),
    VERSION: html(tool.version),
    LABEL: html(tool.label),
    SUMMARY: html(tool.summary),
    NOTES: tool.notes.map(note => "    <li>" + html(note) + "</li>").join("\n"),
    SOURCE: html(source),
    BOOKMARK_URL: html(url),
  };
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(replacements, name)) throw new Error("Unknown installer field " + name);
    return replacements[name];
  });
}

const expected = new Set(tools.map(tool => tool.installer));
if (expected.size !== tools.length) throw new Error("Duplicate installer filename in tools.json");
if (!check) await mkdir(output, { recursive: true });
for (const tool of tools) {
  const destination = new URL(tool.installer, output);
  const content = await render(tool);
  if (check) {
    if (await readFile(destination, "utf8") !== content) {
      throw new Error("Stale installer: " + tool.installer + ". Run npm run build.");
    }
  } else {
    await writeFile(destination, content, "utf8");
  }
}
for (const file of await readdir(output)) {
  if (file.endsWith(".html") && !expected.has(file)) {
    throw new Error("Unexpected installer: " + file);
  }
}
console.log((check ? "Verified " : "Built ") + tools.length + " installers in " + fileURLToPath(output));

// The extension's generated modules and icons live in the distribution,
// so materialize them even when checking a fresh checkout against the archive.
await buildCores();

// Only exact, fixed error messages from our own source can appear in reports.
// Never copy a site's message, a template containing a name or an arbitrary exception.
const allowed = new Set();
for (const name of ['app','connection','music','collection','imports','actions','cores']) {
  const source = await readFile(new URL('extension/' + name + '.js', root), 'utf8');
  const messages = /\b(?:Error|fail|problem|blocked)\(\s*(?:'([^'\\\r\n]+)'|"([^"\\\r\n]+)")\s*\)/gu;
  for (const match of source.matchAll(messages)) allowed.add(match[1] || match[2]);
}
await writeFile(new URL('extension/report-messages.js', root),
  '// Generated from fixed error messages by scripts/build.mjs.\nexport const messages = new Set(' +
  JSON.stringify([...allowed].sort(), null, 2) + ');\n');

const icons = new URL("extension/icons/", root);
const packageFolder = new URL("node_modules/lucide-static/", root);
await mkdir(icons, {recursive:true});
for (const name of ["library","list-plus","shuffle","users","copy-minus","heart",
                    "activity","circle-check","circle-x","triangle-alert","LICENSE"]) {
  const license = name === "LICENSE";
  const color = ({"activity":"#086253","circle-check":"#086253","circle-x":"#a4342b","triangle-alert":"#8c541e"})[name] || "#f4fffa";
  const source = await readFile(new URL(license ? name : "icons/" + name + ".svg", packageFolder), "utf8");
  const content = license ? source : source.replace("currentColor",color);
  const target = new URL(license ? "LICENSE.txt" : name + ".svg", icons);
  await writeFile(target, content);
}
