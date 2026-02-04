import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates");
const DEFAULT_TEMPLATE_PATH = join(REPO_ROOT, ".template.default");

function resolveTemplateArg() {
  const args = process.argv.slice(2);
  return args.find((arg) => !arg.startsWith("--"));
}

async function listTemplateFolders() {
  try {
    const entries = await readdir(TEMPLATES_DIR, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function matchTemplateName(requested: string, available: string[]) {
  if (!requested) return null;
  const direct = available.find((name) => name === requested);
  if (direct) return direct;
  const lower = requested.toLowerCase();
  return available.find((name) => name.toLowerCase() === lower) || null;
}

async function readDefaultTemplate() {
  try {
    const raw = await readFile(DEFAULT_TEMPLATE_PATH, "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function main() {
  const arg = resolveTemplateArg();
  const available = await listTemplateFolders();
  if (available.length === 0) {
    throw new Error("No templates found. Add a folder under templates/ and try again.");
  }
  if (!arg) {
    const current = await readDefaultTemplate();
    const header = current ? `Current default: ${current}` : "No default template set.";
    throw new Error(
      `${header}\n` +
        `Usage: bun run default <template>\n` +
        `Available templates: ${available.join(", ")}`,
    );
  }
  const trimmed = arg.trim();
  if (!trimmed) {
    throw new Error(`Template name is empty. Available templates: ${available.join(", ")}`);
  }
  const matched = matchTemplateName(trimmed, available);
  if (!matched) {
    throw new Error(`Template not found: ${trimmed}. Available templates: ${available.join(", ")}`);
  }
  await writeFile(DEFAULT_TEMPLATE_PATH, `${matched}\n`, "utf8");
  console.log(`Default template set to "${matched}".`);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
