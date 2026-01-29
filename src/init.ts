import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const SRC_DIR = import.meta.dir;
const REPO_ROOT = join(SRC_DIR, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates");

type InitOptions = {
  template: string;
  dest: string;
  force: boolean;
  help: boolean;
};

const IGNORE = new Set(["node_modules", "dist", ".git", ".DS_Store"]);

function parseArgs(argv: string[]): InitOptions {
  const opts: InitOptions = {
    template: "",
    dest: ".",
    force: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--force") {
      opts.force = true;
      continue;
    }
    if (arg === "--template") {
      opts.template = argv[i + 1] || "";
      i++;
      continue;
    }
    if (arg === "--dest") {
      opts.dest = argv[i + 1] || ".";
      i++;
      continue;
    }
  }

  return opts;
}

async function pathIsDir(path: string) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function ensureEmptyDir(path: string, force: boolean) {
  await mkdir(path, { recursive: true });
  const entries = await readdir(path);
  const filtered = entries.filter((entry) => entry !== ".DS_Store");
  if (filtered.length > 0 && !force) {
    throw new Error(
      `Destination is not empty: ${path}\n` +
        `Use --force to overwrite or choose an empty directory.`,
    );
  }
}

async function copyDir(srcDir: string, destDir: string) {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORE.has(entry.name)) continue;
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.template) {
    console.log(`Usage:
  bun run init -- --template page|web3 --dest ./my-app [--force]

Options:
  --template   Template to use ("page" or "web3")
  --dest       Output directory (default: current directory)
  --force      Overwrite files in a non-empty directory
`);
    if (!opts.template) process.exit(1);
    return;
  }

  const templateDir = join(TEMPLATES_DIR, opts.template);
  if (!(await pathIsDir(templateDir))) {
    throw new Error(`Template not found: ${templateDir}`);
  }

  const destDir = resolve(process.cwd(), opts.dest);
  await ensureEmptyDir(destDir, opts.force);
  await copyDir(templateDir, destDir);

  console.log(`Initialized ${opts.template} starter in ${destDir}`);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
