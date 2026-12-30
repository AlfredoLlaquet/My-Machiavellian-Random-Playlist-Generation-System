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

// A diagnostic report can repeat a fixed label from the program, never
// a name, a page's own message or the result of a string interpolation.
// Read the actual strings with the same parser that builds the bookmarklets.
const labels = {
  messages: new Set(), warningMessages: new Set(), counterNames: new Set(),
  operationNames: new Set(), localCalls: new Set(['helper.version', 'imports.issues', 'diagnostics.save'])
};
function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = literal(node.left), right = literal(node.right);
    if (left && right) return left + right;
  }
}
function collect(node, into, prefix = '') {
  if (node?.type === 'ConditionalExpression') {
    collect(node.consequent, into, prefix);
    collect(node.alternate, into, prefix);
    return;
  }
  const value = literal(node);
  if (value && !/[\r\n]|Alfredo's/.test(value)) into.add(prefix + value);
}
function inspect(node, name) {
  if (node.type === 'CallExpression' || node.type === 'NewExpression') {
    const method = node.callee.name ?? node.callee.property?.name;
    const [first, second] = node.arguments;
    if (['Error','fail','problem','blocked'].includes(method)) collect(first, labels.messages);
    if (name !== 'cores') {
      if (['warn','notify'].includes(method)) collect(first, labels.warningMessages);
      if (['run','monitored','button','protectedButton','newReport'].includes(method)) collect(first, labels.operationNames);
      if (method === 'action' && name === 'actions') collect(second, labels.localCalls, 'actions.');
      if (method === 'localPages' && name === 'imports') collect(second, labels.localCalls, 'imports.');
      if (method === 'db') collect(first, labels.localCalls);
    }
  }
  if (node.type === 'VariableDeclarator' && ['explanations','reasons'].includes(node.id.name))
    for (const field of node.init?.properties || []) collect(field.value, labels.warningMessages);
  if (name === 'connection' && node.type === 'AssignmentExpression' && node.left.name === 'stopped')
    collect(node.right, labels.messages);
  if (node.type === 'Property' && ['collection','actions','ratings','imports','artist-search','albums','connection'].includes(name)
      && /^[A-Z][A-Za-z0-9 ()-]{1,80}$/.test(literal(node.key) || '')) collect(node.key, labels.counterNames);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) if (item?.type) inspect(item, name);
    } else if (child?.type) inspect(child, name);
  }
}
for (const name of ['app','connection','music','collection','albums','imports','artist-search','actions','ratings','cores']) {
  const source = await readFile(new URL('extension/' + name + '.js', root), 'utf8');
  const {ast} = await minify(source, {module:true, compress:false, mangle:false, format:{ast:true, code:false}});
  inspect(ast.to_mozilla_ast(), name);
}
for (const name of ['host','database','albums','imports','actions']) {
  const source = await readFile(new URL('native/' + name + '.py', root), 'utf8');
  // The helper also checks the literal against its own source before sending it.
  const fixed = /(?:ValueError\(|,|message=)\s*"([A-Z][a-z]+ [^"\\\r\n{}]+\.)"\s*\)/gu;
  for (const [,value] of source.matchAll(fixed)) if (!value.includes("Alfredo's")) labels.messages.add(value);
}
await writeFile(new URL('extension/report-messages.js', root),
  '// Generated from fixed labels by scripts/build.mjs.\n' +
  Object.entries(labels).map(([name, values]) =>
    'export const ' + name + ' = new Set(' + JSON.stringify([...values].sort(), null, 2) + ');\n').join(''));

const icons = new URL("extension/icons/", root);
const packageFolder = new URL("node_modules/lucide-static/", root);
await mkdir(icons, {recursive:true});
for (const name of ["library","list-plus","shuffle","users","copy-minus","heart",
                    "activity","circle-check","circle-x","pause","circle-stop","LICENSE"]) {
  const license = name === "LICENSE";
  const color = ({"activity":"#086253","circle-check":"#086253","circle-x":"#a4342b","pause":"#086253","circle-stop":"#086253"})[name] || "#f4fffa";
  const source = await readFile(new URL(license ? name : "icons/" + name + ".svg", packageFolder), "utf8");
  const content = license ? source : source.replace("currentColor",color);
  const target = new URL(license ? "LICENSE.txt" : name + ".svg", icons);
  await writeFile(target, content);
}
