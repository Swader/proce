import { join, extname } from "node:path";
import { readFile, readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";

const REPO_ROOT = join(import.meta.dir, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates");
const DIST_DIR = join(REPO_ROOT, "dist");
const DEFAULT_TEMPLATE_PATH = join(REPO_ROOT, ".template.default");
const PORT = Number(process.env.PORT || 8080);
const DOTENV_PATH = join(REPO_ROOT, ".env");
const DOTENV_LOCAL_PATH = join(REPO_ROOT, ".env.local");
const RPC_PATH = "/__rpc";
const ANVIL_CHAIN_ID = 31337;
const DETECT_TTL_MS = 2000;
let cachedAnvilUrl: string | null = null;
let lastDetectAt = 0;
let selectedAnvilUrl: string | null = null;
let requestedTemplate: string | null = null;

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

type ChainConfig = {
  id: number;
  name: string;
  rpcUrl: string;
  explorerUrl: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
};

type AppConfig = {
  chains: ChainConfig[];
  defaultChainId: number;
  townsquareAddresses: Record<string, string>;
  ens: { rpcUrl: string; chainId: number };
};

type AnvilCandidate = {
  url: string;
  chainId: number;
  blockNumber?: number;
  source: string;
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function contentTypeForPath(pathname: string) {
  return MIME_TYPES[extname(pathname).toLowerCase()] || "application/octet-stream";
}

function parseEnvText(text: string) {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/g)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

async function dirExists(path: string) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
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

async function readDefaultTemplate() {
  try {
    const raw = await readFile(DEFAULT_TEMPLATE_PATH, "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function matchTemplateName(requested: string, available: string[]) {
  if (!requested) return null;
  const direct = available.find((name) => name === requested);
  if (direct) return direct;
  const lower = requested.toLowerCase();
  return available.find((name) => name.toLowerCase() === lower) || null;
}

async function resolveTemplateSelection(templateArg?: string) {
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
  if (await dirExists(candidate)) return matched;
  throw new Error(`Template not found: ${requested}. Available templates: ${available.join(", ")}.`);
}

async function runBuild(templateName: string) {
  const child = Bun.spawn(["bun", "run", "build", templateName], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

async function loadEnv() {
  const env: Record<string, string> = { ...process.env };
  try {
    const raw = await readFile(DOTENV_PATH, "utf8");
    const parsed = parseEnvText(raw);
    for (const [k, v] of Object.entries(parsed)) {
      if (!(k in env)) env[k] = v;
    }
  } catch {
    // ignore missing .env
  }
  try {
    const raw = await readFile(DOTENV_LOCAL_PATH, "utf8");
    const parsed = parseEnvText(raw);
    for (const [k, v] of Object.entries(parsed)) {
      if (!(k in process.env)) env[k] = v;
    }
  } catch {
    // ignore missing .env.local
  }
  if (!env.APP_CHAINS_JSON && env.APP_CHAINS) {
    env.APP_CHAINS_JSON = env.APP_CHAINS;
  }
  return env;
}

function readEnv(env: Record<string, string>, key: string, fallback = "") {
  return env[key] ?? fallback;
}

function parseJsonEnv<T>(env: Record<string, string>, key: string, fallback: T) {
  const raw = readEnv(env, key, "").trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractConfigFromHtml(html: string): AppConfig | null {
  const marker = "window.__APP_CONFIG__ =";
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = idx + marker.length;
  const end = html.indexOf(";", start);
  if (end === -1) return null;
  const jsonText = html.slice(start, end).trim();
  try {
    return JSON.parse(jsonText) as AppConfig;
  } catch {
    return null;
  }
}

function buildConfigFromEnv(env: Record<string, string>): AppConfig | null {
  const chains = parseJsonEnv<ChainConfig[]>(env, "APP_CHAINS_JSON", []);
  if (!Array.isArray(chains) || chains.length === 0) return null;
  const fallbackChainId = Number(chains[0]?.id ?? 1);
  const defaultChainId = Number(readEnv(env, "APP_DEFAULT_CHAIN_ID", String(fallbackChainId)));
  const townsquareAddresses = parseJsonEnv<Record<string, string>>(env, "TOWNSQUARE_ADDRESSES_JSON", {});
  const ensRpcUrl = readEnv(env, "ENS_RPC_URL", "");
  const ensChainId = Number(readEnv(env, "ENS_CHAIN_ID", "1"));
  return {
    chains,
    defaultChainId,
    townsquareAddresses,
    ens: { rpcUrl: ensRpcUrl, chainId: ensChainId },
  };
}

async function probeChainId(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: string };
    return json?.result ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function probeBlockNumber(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: string };
    if (!json?.result) return null;
    return Number.parseInt(json.result, 16);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function parsePortList(raw: string) {
  return raw
    .split(/[,\s]+/g)
    .map((item) => Number(item.trim()))
    .filter((value) => Number.isFinite(value));
}

function parseUrlList(raw: string) {
  return raw
    .split(/[,\s]+/g)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function detectAnvilCandidates(env: Record<string, string>, config: AppConfig | null) {
  const urls = new Set<string>();
  const sources = new Map<string, string>();

  const directUrl = readEnv(env, "ANVIL_RPC_URL", "").trim();
  if (directUrl) {
    urls.add(directUrl);
    sources.set(directUrl, "ANVIL_RPC_URL");
  }

  const urlList = parseUrlList(readEnv(env, "ANVIL_RPC_URLS", ""));
  for (const url of urlList) {
    urls.add(url);
    sources.set(url, "ANVIL_RPC_URLS");
  }

  const portList = parsePortList(readEnv(env, "ANVIL_PORTS", ""));
  for (const port of portList) {
    const url = `http://127.0.0.1:${port}`;
    urls.add(url);
    sources.set(url, "ANVIL_PORTS");
  }

  const anvilPort = Number(readEnv(env, "ANVIL_PORT", ""));
  if (Number.isFinite(anvilPort)) {
    const url = `http://127.0.0.1:${anvilPort}`;
    urls.add(url);
    sources.set(url, "ANVIL_PORT");
  }

  urls.add("http://127.0.0.1:8545");
  for (let p = 8546; p <= 8555; p++) {
    urls.add(`http://127.0.0.1:${p}`);
  }

  const configChains = config?.chains ?? [];
  for (const chain of configChains) {
    if (chain.rpcUrl?.includes("127.0.0.1") || chain.rpcUrl?.includes("localhost")) {
      urls.add(chain.rpcUrl);
      sources.set(chain.rpcUrl, "APP_CHAINS_JSON");
    }
  }

  const found: AnvilCandidate[] = [];
  for (const url of urls) {
    const chainIdHex = await probeChainId(url);
    if (!chainIdHex) continue;
    const chainId = Number.parseInt(chainIdHex, 16);
    if (chainId !== ANVIL_CHAIN_ID) continue;
    const blockNumber = await probeBlockNumber(url);
    found.push({
      url,
      chainId,
      blockNumber: blockNumber ?? undefined,
      source: sources.get(url) ?? "scan",
    });
  }
  return found;
}

function prompt(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function selectAnvilUrl(env: Record<string, string>, config: AppConfig | null) {
  const candidates = await detectAnvilCandidates(env, config);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].url;
  if (!process.stdin.isTTY) return candidates[0].url;

  console.log("\nMultiple Anvil RPCs detected:");
  candidates.forEach((candidate, index) => {
    const blockLabel =
      candidate.blockNumber !== undefined ? `block ${candidate.blockNumber}` : "block ?";
    console.log(
      `${index + 1}) ${candidate.url} (${blockLabel}, source: ${candidate.source})`,
    );
  });

  const answer = await prompt(`Select Anvil RPC [1-${candidates.length}]: `);
  const choice = Number.parseInt(answer, 10);
  if (!Number.isFinite(choice) || choice < 1 || choice > candidates.length) {
    return candidates[0].url;
  }
  return candidates[choice - 1].url;
}

async function detectAnvilUrl(env: Record<string, string>, config: AppConfig | null) {
  const candidates = await detectAnvilCandidates(env, config);
  return candidates[0]?.url ?? null;
}

async function getAnvilUrl(env: Record<string, string>, config: AppConfig | null) {
  if (selectedAnvilUrl) return selectedAnvilUrl;
  const now = Date.now();
  if (cachedAnvilUrl && now - lastDetectAt < DETECT_TTL_MS) {
    return cachedAnvilUrl;
  }
  const detected = await detectAnvilUrl(env, config);
  cachedAnvilUrl = detected;
  lastDetectAt = now;
  return cachedAnvilUrl;
}

function updateConfigForAnvil(config: AppConfig, rpcUrl: string) {
  const updated = { ...config };
  updated.chains = config.chains.map((chain) =>
    chain.id === ANVIL_CHAIN_ID || chain.name.toLowerCase() === "anvil"
      ? { ...chain, rpcUrl, name: chain.name || "Anvil" }
      : chain,
  );
  return updated;
}

function replaceAppConfig(html: string, config: AppConfig) {
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  return html.replace(
    /window\.__APP_CONFIG__\s*=\s*[^;]*;/,
    `window.__APP_CONFIG__ = ${json};`,
  );
}

async function renderIndexHtml(origin: string, templateName?: string | null) {
  const indexPath = join(DIST_DIR, "index.html");
  const file = Bun.file(indexPath);
  if (!(await file.exists())) {
    const hint = templateName ? `Run bun run build ${templateName} first.` : "Run bun run build first.";
    return new Response(hint, { status: 404 });
  }

  let html = await file.text();
  const env = await loadEnv();
  const envConfig = buildConfigFromEnv(env);
  const baseConfig = envConfig ?? extractConfigFromHtml(html);
  if (baseConfig) {
    const detectedAnvil = await getAnvilUrl(env, baseConfig);
    const finalConfig = detectedAnvil
      ? updateConfigForAnvil(baseConfig, `${origin}${RPC_PATH}`)
      : baseConfig;
    html = replaceAppConfig(html, finalConfig);
  }

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

async function handleRpcProxy(req: Request) {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const env = await loadEnv();
  const envConfig = buildConfigFromEnv(env);
  const anvilUrl = await getAnvilUrl(env, envConfig);
  if (!anvilUrl) {
    return new Response("Anvil RPC not detected.", { status: 502 });
  }
  const body = await req.arrayBuffer();
  const res = await fetch(anvilUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const data = await res.arrayBuffer();
  return new Response(data, {
    status: res.status,
    headers: { "content-type": "application/json" },
  });
}

async function startServer() {
  const env = await loadEnv();
  const config = buildConfigFromEnv(env);
  selectedAnvilUrl = await selectAnvilUrl(env, config);
  if (selectedAnvilUrl) {
    cachedAnvilUrl = selectedAnvilUrl;
    lastDetectAt = Date.now();
    console.log(`Using Anvil RPC: ${selectedAnvilUrl}`);
  }

  const server = Bun.serve({
    port: PORT,
    async fetch(req) {
      const url = new URL(req.url);
      const requestPath = decodeURIComponent(url.pathname);
      const relativePath = requestPath === "/" ? "/index.html" : requestPath;
      const filePath = join(DIST_DIR, relativePath);

      if (requestPath === RPC_PATH) {
        return handleRpcProxy(req);
      }

      if (!filePath.startsWith(DIST_DIR)) {
        return new Response("Not found", { status: 404 });
      }

      if (relativePath === "/index.html") {
        return renderIndexHtml(url.origin, requestedTemplate);
      }

      const file = Bun.file(filePath);
      if (await file.exists()) {
        return new Response(file, {
          headers: { "Content-Type": contentTypeForPath(filePath) },
        });
      }

      return renderIndexHtml(url.origin, requestedTemplate);
    },
  });

  console.log(`Preview server running on http://localhost:${server.port}`);
}

async function main() {
  const templateArg = resolveTemplateArg();
  requestedTemplate = await resolveTemplateSelection(templateArg);
  await runBuild(requestedTemplate);
  await startServer();
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
