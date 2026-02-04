import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SRC_DIR = import.meta.dir;
const REPO_ROOT = join(SRC_DIR, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates");
const DIST_DIR = join(REPO_ROOT, "dist");
const DIST_META = join(DIST_DIR, ".build.json");
const DOTENV_PATH = join(REPO_ROOT, ".env");
const DOTENV_LOCAL_PATH = join(REPO_ROOT, ".env.local");
const ROOT_PACKAGE_JSON = join(REPO_ROOT, "package.json");
const DEFAULT_TEMPLATE_PATH = join(REPO_ROOT, ".template.default");

function resolveTemplateArg() {
  const args = process.argv.slice(2);
  const named = args.find((arg) => arg.startsWith("--template="));
  if (named) return named.split("=").slice(1).join("=");
  const idx = args.indexOf("--template");
  if (idx !== -1) return args[idx + 1];
  return args.find((arg) => !arg.startsWith("--"));
}

function normalizeTemplateName(value?: string) {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

const DEFAULT_ICON_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAp7B8V4AAAAASUVORK5CYII=";
const DEFAULT_ICON_DATA_URI = `data:image/png;base64,${DEFAULT_ICON_BASE64}`;

const DEFAULT_CHAINS = [
  {
    id: 1,
    name: "Ethereum",
    rpcUrl: "https://eth.llamarpc.com",
    explorerUrl: "https://etherscan.io",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
  {
    id: 11155111,
    name: "Sepolia",
    rpcUrl: "https://rpc.sepolia.org",
    explorerUrl: "https://sepolia.etherscan.io",
    nativeCurrency: { name: "SepoliaETH", symbol: "ETH", decimals: 18 },
  },
];

function dataUri(mime: string, bytes: Uint8Array) {
  const base64 = Buffer.from(bytes).toString("base64");
  return `data:${mime};base64,${base64}`;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

async function readFileIfExists(path: string) {
  try {
    return await readFile(path);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function loadDotEnvFile(path: string, existing: Set<string>) {
  try {
    const raw = await readFile(path, "utf8");
    for (const line of raw.split(/\r?\n/g)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq === -1) continue;
      const k = t.slice(0, eq).trim();
      if (existing.has(k)) continue;
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      process.env[k] = v;
    }
  } catch {
    // Optional: users may already have loaded env vars into their shell.
  }
}

async function loadDotEnvIfPresent() {
  const existing = new Set(Object.keys(process.env));
  await loadDotEnvFile(DOTENV_PATH, existing);
  await loadDotEnvFile(DOTENV_LOCAL_PATH, existing);
}

async function resolveAppName(packageJsonPaths: string[]) {
  const fromEnv = (process.env.APP_NAME || "").trim();
  if (fromEnv) return fromEnv;
  for (const path of packageJsonPaths) {
    const raw = await readFileIfExists(path);
    if (!raw) continue;
    try {
      const pkg = JSON.parse(raw.toString("utf8")) as { name?: string };
      if (pkg?.name?.trim()) return pkg.name.trim();
    } catch {
      // Ignore malformed package.json and fall back to default.
    }
  }
  return "Progressive Centralization Starter";
}

async function resolveAppDescription() {
  const fromEnv = (process.env.APP_DESCRIPTION || "").trim();
  if (fromEnv) return fromEnv;
  return "Single-file frontend tuned for IPFS, ENS, and Arweave deployment.";
}

function readEnv(key: string, fallback = "") {
  const raw = process.env[key];
  return raw !== undefined ? raw : fallback;
}

function parseJsonEnv<T>(key: string, fallback: T) {
  const raw = readEnv(key, "").trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.warn(`Failed to parse ${key} JSON; using defaults.`);
    return fallback;
  }
}

function buildAppConfig() {
  const parsedChains = parseJsonEnv("APP_CHAINS_JSON", DEFAULT_CHAINS);
  const chains = Array.isArray(parsedChains) && parsedChains.length ? parsedChains : DEFAULT_CHAINS;
  const fallbackChainId = Number(chains[0]!.id);
  const defaultChainId = Number(readEnv("APP_DEFAULT_CHAIN_ID", String(fallbackChainId)));
  const townsquareAddresses = parseJsonEnv<Record<string, string>>("TOWNSQUARE_ADDRESSES_JSON", {});
  const ensFallbackChain =
    Array.isArray(chains) && chains.length ? (chains.find((c) => Number(c.id) === 1) ?? chains[0]) : null;
  const ensRpcUrl = readEnv("ENS_RPC_URL", ensFallbackChain ? String(ensFallbackChain.rpcUrl || "") : "");
  const ensChainId = Number(readEnv("ENS_CHAIN_ID", ensFallbackChain ? String(ensFallbackChain.id) : "1"));

  return {
    chains,
    defaultChainId,
    townsquareAddresses,
    ens: {
      rpcUrl: ensRpcUrl,
      chainId: ensChainId,
    },
  };
}

async function inlinePublicAssets(html: string, publicDir: string, appName: string) {
  const readAsDataUri = async (name: string, mime: string, fallback: string) => {
    const bytes = await readFileIfExists(join(publicDir, name));
    if (!bytes) return fallback;
    return dataUri(mime, bytes);
  };

  const faviconIco = await readAsDataUri("favicon.ico", "image/x-icon", DEFAULT_ICON_DATA_URI);
  const favicon32 = await readAsDataUri("favicon-32x32.png", "image/png", DEFAULT_ICON_DATA_URI);
  const favicon16 = await readAsDataUri("favicon-16x16.png", "image/png", DEFAULT_ICON_DATA_URI);
  const appleTouch = await readAsDataUri("apple-touch-icon.png", "image/png", DEFAULT_ICON_DATA_URI);
  const ogImage = await readAsDataUri("og_image.jpeg", "image/jpeg", DEFAULT_ICON_DATA_URI);

  html = html.replace('href="./favicon.ico"', () => `href="${faviconIco}"`);
  html = html.replace('href="./favicon-32x32.png"', () => `href="${favicon32}"`);
  html = html.replace('href="./favicon-16x16.png"', () => `href="${favicon16}"`);
  html = html.replace('href="./apple-touch-icon.png"', () => `href="${appleTouch}"`);
  html = html.replace('content="./og_image.jpeg"', () => `content="${ogImage}"`);

  const manifestData = await inlineWebManifest(publicDir, appName);
  html = html.replace('href="./site.webmanifest"', () => `href="${manifestData}"`);

  return html;
}

async function inlineWebManifest(publicDir: string, appName: string) {
  const raw = await readFileIfExists(join(publicDir, "site.webmanifest"));
  const fallbackManifest = {
    name: appName,
    short_name: appName,
    icons: [
      { src: DEFAULT_ICON_DATA_URI, sizes: "32x32", type: "image/png" },
      { src: DEFAULT_ICON_DATA_URI, sizes: "192x192", type: "image/png" },
    ],
    start_url: ".",
    display: "standalone",
    background_color: "#0b0f1a",
    theme_color: "#0b0f1a",
  };

  let manifest = fallbackManifest as { icons?: Array<{ src?: string }> };
  if (raw) {
    try {
      manifest = JSON.parse(raw.toString("utf8"));
    } catch {
      manifest = fallbackManifest;
    }
  }

  if (Array.isArray(manifest.icons)) {
    for (const icon of manifest.icons) {
      const src = String(icon?.src ?? "");
      if (!src) continue;
      if (src.startsWith("data:")) continue;
      if (src.startsWith("http://") || src.startsWith("https://")) continue;
      const filename = src.replace(/^\.?\//, "");
      if (!filename) continue;
      if (filename.endsWith(".png")) {
        icon.src = await readAsDataUriSafe(publicDir, filename, "image/png");
      } else if (filename.endsWith(".ico")) {
        icon.src = await readAsDataUriSafe(publicDir, filename, "image/x-icon");
      } else if (filename.endsWith(".jpg") || filename.endsWith(".jpeg")) {
        icon.src = await readAsDataUriSafe(publicDir, filename, "image/jpeg");
      }
    }
  }

  return dataUri("application/manifest+json", Buffer.from(JSON.stringify(manifest)));
}

async function readAsDataUriSafe(publicDir: string, filename: string, mime: string) {
  const bytes = await readFileIfExists(join(publicDir, filename));
  if (!bytes) return DEFAULT_ICON_DATA_URI;
  return dataUri(mime, bytes);
}

async function copyDir(srcDir: string, destDir: string) {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir);
  for (const name of entries) {
    const src = join(srcDir, name);
    const dest = join(destDir, name);
    const s = await stat(src);
    if (s.isDirectory()) {
      await copyDir(src, dest);
    } else if (s.isFile()) {
      await copyFile(src, dest);
    }
  }
}

async function dirExists(path: string) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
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

async function resolveTemplateRoot(templateArg?: string) {
  const available = await listTemplateFolders();
  if (available.length === 0) {
    throw new Error("No templates found. Add a folder under templates/ and try again.");
  }

  const normalized = normalizeTemplateName(templateArg);
  const defaultTemplate = normalized ? null : await readDefaultTemplate();
  const requested = normalized ?? defaultTemplate;
  if (!requested) {
    throw new Error(
      `No template specified. Available templates: ${available.join(", ")}.\n` +
        `Set a default with: bun run default <template>`,
    );
  }
  const matched = matchTemplateName(requested, available);
  if (!matched) {
    const hint = `Available templates: ${available.join(", ")}.`;
    const note = defaultTemplate && !normalized ? ` Default "${defaultTemplate}" not found.` : "";
    throw new Error(`Template not found: ${requested}.${note} ${hint}`);
  }
  const candidate = join(TEMPLATES_DIR, matched);
  if (await dirExists(candidate)) {
    return { name: matched, root: candidate };
  }
  throw new Error(`No templates found. Add a folder under templates/ or pass --template <name>.`);
}

async function main() {
  const templateArg = resolveTemplateArg();
  const { name: templateName, root: templateRoot } = await resolveTemplateRoot(templateArg);
  const templateSrc = join(templateRoot, "src");
  const templatePublic = join(templateRoot, "public");
  const templatePackageJson = join(templateRoot, "package.json");
  const packageCandidates =
    templateRoot === REPO_ROOT ? [ROOT_PACKAGE_JSON] : [templatePackageJson, ROOT_PACKAGE_JSON];

  await loadDotEnvIfPresent();

  const entryPath = join(templateSrc, "main.ts");
  const build = await Bun.build({
    entrypoints: [entryPath],
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "none",
  });

  if (!build.success) {
    console.error(build.logs);
    process.exit(1);
  }

  const bundledJs = await build.outputs[0]!.text();
  const css = await readFile(join(templateSrc, "styles.css"), "utf8");
  const templateHtml = await readFile(join(templateSrc, "template.html"), "utf8");

  const rawAppName = await resolveAppName(packageCandidates);
  const rawDescription = await resolveAppDescription();
  const appName = escapeHtml(rawAppName);
  const appDescription = escapeHtml(rawDescription);
  const appConfig = buildAppConfig();
  const appConfigJson = JSON.stringify(appConfig).replace(/</g, "\\u003c");

  let htmlWithInline = templateHtml
    .replaceAll("__APP_TITLE__", appName)
    .replaceAll("__APP_DESCRIPTION__", appDescription)
    .replace("__APP_CONFIG_JSON__", () => appConfigJson)
    .replace("__INLINE_CSS__", () => css);

  await mkdir(DIST_DIR, { recursive: true });

  const inlineThreshold = Number(readEnv("INLINE_JS_MAX_BYTES", "500000"));
  const forceExternal = readEnv("FORCE_EXTERNAL_JS", "0").trim() === "1";
  const jsSize = Buffer.byteLength(bundledJs, "utf8");
  if (!forceExternal && jsSize <= inlineThreshold) {
    htmlWithInline = htmlWithInline.replace(
      "__APP_SCRIPT__",
      () => `<script type="module">\n${bundledJs}\n</script>`,
    );
  } else {
    await writeFile(join(DIST_DIR, "app.js"), bundledJs, "utf8");
    htmlWithInline = htmlWithInline.replace(
      "__APP_SCRIPT__",
      () => `<script type="module" src="./app.js"></script>`,
    );
  }

  const html = await inlinePublicAssets(htmlWithInline, templatePublic, rawAppName);

  await writeFile(join(DIST_DIR, "index.html"), html, "utf8");
  await writeFile(DIST_META, JSON.stringify({ template: templateName, builtAt: new Date().toISOString() }), "utf8");

  if (await dirExists(templatePublic)) {
    await copyDir(templatePublic, DIST_DIR);
  }

  console.log("Built:", join(DIST_DIR, "index.html"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
