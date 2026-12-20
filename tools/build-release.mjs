// Builds the release package described in the operating guide (section 4.1):
// a ZIP of the extension source only (no tests, node_modules, captured data or secrets) plus a SHA-256 checksum.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createZip } from "../lib/zip.js";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INCLUDE = ["manifest.json", "service-worker.js", "content", "sidepanel", "lib", "docs", "README.md", "LICENSE"];
const args = process.argv.slice(2);
const outputIndex = args.indexOf("--output");
const outputDir = resolve(outputIndex >= 0 && args[outputIndex + 1] ? args[outputIndex + 1] : join(repo, "dist"));

try {
  const manifest = JSON.parse(await readFile(join(repo, "manifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const readme = await readFile(join(repo, "README.md"), "utf8");
  const version = manifest.version;
  const problems = [];
  if (pkg.version !== version) problems.push(`package.json version ${pkg.version} differs from manifest ${version}.`);
  if (!readme.includes(`\`${version}\``)) problems.push(`README.md does not mention version \`${version}\`.`);
  if (problems.length) throw new Error(`Version is not frozen consistently:\n${problems.join("\n")}`);

  const files = {};
  for (const entry of INCLUDE) await collect(join(repo, entry), files);
  const zip = createZip(files);
  const name = `tillit-fb-research-collector-v${version}.zip`;
  const digest = createHash("sha256").update(zip).digest("hex");
  await mkdir(outputDir, { recursive: true });
  await writeFile(join(outputDir, name), zip);
  await writeFile(join(outputDir, `${name}.sha256`), `${digest}  ${name}\n`);
  console.log(`Release ${version}: ${Object.keys(files).length} files -> ${join(outputDir, name)}`);
  console.log(`SHA-256 ${digest}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

async function collect(path, files) {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOTDIR") throw error;
    files[relative(repo, path).split(sep).join("/")] = await readFile(path, "utf8");
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    await collect(join(path, entry.name), files);
  }
}
