import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";
import { S3Client, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { ANT, ARIO, ArweaveSigner } from "@ar.io/sdk";
import { CID } from "multiformats/cid";
import { createPublicClient, createWalletClient, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import Arweave from "arweave";

const SRC_DIR = import.meta.dir;
const REPO_ROOT = join(SRC_DIR, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates");
const DOTENV_PATH = join(REPO_ROOT, ".env");
const DOTENV_LOCAL_PATH = join(REPO_ROOT, ".env.local");
const DIST_INDEX = join(REPO_ROOT, "dist", "index.html");
const DIST_APP_JS = join(REPO_ROOT, "dist", "app.js");
const PACKAGE_JSON = join(REPO_ROOT, "package.json");
const DEFAULT_TEMPLATE_PATH = join(REPO_ROOT, ".template.default");

const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as const;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as const;

type EnsUpdateResult = {
  txHash?: `0x${string}`;
  resolver: `0x${string}`;
  contenthash: `0x${string}`;
  skipped: boolean;
};

type ArnsUpdateResult = {
  id?: string;
  processId: string;
  undername: string;
  skipped: boolean;
  transactionId?: string;
};

type ChainConfig = {
  id: number;
  name?: string;
  rpcUrl?: string;
};

const ENS_REGISTRY_ABI = [
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [{ name: "node", type: "bytes32" }],
    outputs: [{ name: "owner", type: "address" }],
  },
  {
    type: "function",
    name: "resolver",
    stateMutability: "view",
    inputs: [{ name: "node", type: "bytes32" }],
    outputs: [{ name: "resolver", type: "address" }],
  },
  {
    type: "function",
    name: "setResolver",
    stateMutability: "nonpayable",
    inputs: [
      { name: "node", type: "bytes32" },
      { name: "resolver", type: "address" },
    ],
    outputs: [],
  },
] as const;

const RESOLVER_ABI = [
  {
    type: "function",
    name: "setContenthash",
    stateMutability: "nonpayable",
    inputs: [
      { name: "node", type: "bytes32" },
      { name: "hash", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "contenthash",
    stateMutability: "view",
    inputs: [{ name: "node", type: "bytes32" }],
    outputs: [{ name: "hash", type: "bytes" }],
  },
] as const;

const ADDR_RESOLVER_ABI = [
  {
    type: "function",
    name: "addr",
    stateMutability: "view",
    inputs: [{ name: "node", type: "bytes32" }],
    outputs: [{ name: "addr", type: "address" }],
  },
] as const;

const NAMEWRAPPER_ABI = [
  {
    type: "function",
    name: "ownerOf",
    stateMutability: "view",
    inputs: [{ name: "id", type: "uint256" }],
    outputs: [{ name: "owner", type: "address" }],
  },
  {
    type: "function",
    name: "setResolver",
    stateMutability: "nonpayable",
    inputs: [
      { name: "node", type: "bytes32" },
      { name: "resolver", type: "address" },
    ],
    outputs: [],
  },
] as const;

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function resolveTemplateArg(argv: string[]) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--template=")) return arg.split("=").slice(1).join("=");
    if (arg === "--template") return argv[i + 1];
    if (arg === "--cid" || arg === "--name") {
      i++;
      continue;
    }
    if (arg.startsWith("--")) continue;
    return arg;
  }
  return null;
}

function normalizeTemplateName(value?: string) {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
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
    // Optional: users may have already loaded env vars into their shell.
  }
}

async function loadDotEnvIfPresent() {
  const existing = new Set(Object.keys(process.env));
  await loadDotEnvFile(DOTENV_PATH, existing);
  await loadDotEnvFile(DOTENV_LOCAL_PATH, existing);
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

function requiredEnv(key: string) {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key}`);
  return v;
}

function firstEnv(keys: string[]) {
  for (const key of keys) {
    const value = process.env[key];
    if (value) return { key, value };
  }
  return null;
}

function parseJsonEnv<T>(key: string) {
  const raw = process.env[key];
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function resolveEnsRpcUrl() {
  if (process.env.ENS_RPC_URL) return process.env.ENS_RPC_URL;
  const chains =
    parseJsonEnv<ChainConfig[]>("APP_CHAINS_JSON") ||
    parseJsonEnv<ChainConfig[]>("APP_CHAINS") ||
    [];
  const targetChainId = Number(process.env.ENS_CHAIN_ID || "1");
  const matched = Array.isArray(chains)
    ? chains.find((chain) => Number(chain.id) === targetChainId) || chains.find((chain) => Number(chain.id) === 1)
    : null;
  if (matched?.rpcUrl) return matched.rpcUrl;
  if (process.env.ETH_RPC_URL) return process.env.ETH_RPC_URL;
  return "https://eth.llamarpc.com";
}

async function readPackageJson() {
  try {
    const raw = await readFile(PACKAGE_JSON, "utf8");
    return JSON.parse(raw) as { name?: string; version?: string };
  } catch {
    return null;
  }
}

async function resolveTemplateName(templateArg?: string | null) {
  const available = await listTemplateFolders();
  if (available.length === 0) {
    throw new Error("No templates found. Add a folder under templates/ and try again.");
  }
  const normalized = normalizeTemplateName(templateArg || undefined);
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
    const note = defaultTemplate && !normalized ? ` Default "${defaultTemplate}" not found.` : "";
    throw new Error(`Template not found: ${requested}.${note} Available templates: ${available.join(", ")}.`);
  }
  return matched;
}

function normalizeTag(raw: string) {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

async function resolveAppMeta() {
  const pkg = await readPackageJson();
  const appName = (process.env.APP_NAME || pkg?.name || "progressive-centralization-app").trim();
  const appVersion = (process.env.APP_VERSION || pkg?.version || "0.0.0").trim();
  const rawTag = process.env.APP_TAG || appName;
  const appTag = normalizeTag(rawTag) || "progressive-centralization";
  return { appName, appTag, appVersion };
}

async function loadArweaveKey() {
  const picked = firstEnv(["ARWEAVE_KEY", "ARWEAVE_KEYFILE", "ARWEAVE_WALLET"]);
  if (!picked) return null;

  const raw = picked.value.trim();
  if (!raw) return null;

  const parseJson = (input: string, source: string) => {
    try {
      return JSON.parse(input) as Record<string, unknown>;
    } catch {
      throw new Error(`Failed to parse Arweave key JSON from ${source}.`);
    }
  };

  if (raw.startsWith("{")) {
    return parseJson(raw, `env:${picked.key}`);
  }

  const keyPath = raw.startsWith("/") ? raw : resolve(REPO_ROOT, raw);
  let fileRaw = "";
  try {
    fileRaw = await readFile(keyPath, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      console.warn(`Arweave key file not found (${keyPath}); skipping Arweave upload.`);
      return null;
    }
    throw err;
  }
  return parseJson(fileRaw, keyPath);
}

function parseArweaveGateway() {
  const raw = process.env.ARWEAVE_GATEWAY || "https://arweave.net";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ARWEAVE_GATEWAY URL: ${raw}`);
  }
  const protocol = url.protocol.replace(":", "");
  const port = url.port ? Number(url.port) : protocol === "https" ? 443 : 80;
  return {
    baseUrl: `${url.protocol}//${url.host}`,
    host: url.hostname,
    port,
    protocol,
  };
}

function normalizeArnsName(raw: string) {
  let name = raw.trim();
  if (name.startsWith("ar://")) name = name.slice("ar://".length);
  return name.trim();
}

function parseArnsNetwork() {
  const raw = (process.env.ARNS_NETWORK || "mainnet").trim().toLowerCase();
  if (raw === "mainnet" || raw === "testnet") return raw;
  throw new Error(`ARNS_NETWORK must be "mainnet" or "testnet" (got "${raw}").`);
}

function arioClientForNetwork(network: "mainnet" | "testnet") {
  return network === "testnet" ? ARIO.testnet() : ARIO.mainnet();
}

function parseArnsTtlSeconds() {
  const raw = process.env.ARNS_TTL_SECONDS;
  if (!raw) return 3600;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`ARNS_TTL_SECONDS must be a positive number (got "${raw}").`);
  }
  return Math.floor(value);
}

function bytes32Hex(buf: Buffer) {
  if (buf.length !== 32) throw new Error(`Expected 32 bytes, got ${buf.length}`);
  return ("0x" + buf.toString("hex")) as `0x${string}`;
}

function normalizeEnsName(raw: string) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const ascii = domainToASCII(trimmed);
  if (!ascii) {
    throw new Error(
      `ENS name normalization failed for "${raw}". ` +
        `Ensure the name is valid IDNA/UTS-46 or use an ASCII-compatible name.`,
    );
  }
  return ascii;
}

function ensNamehash(name: string, alreadyNormalized = false): `0x${string}` {
  const te = new TextEncoder();
  let node = Buffer.alloc(32, 0);
  const normalized = alreadyNormalized ? name : normalizeEnsName(name);
  const labels = String(normalized || "")
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse();

  for (const label of labels) {
    const labelHashHex = keccak256(te.encode(label));
    const labelHash = Buffer.from(labelHashHex.slice(2), "hex");
    const combined = Buffer.concat([node, labelHash]);
    const nodeHex = keccak256(combined);
    node = Buffer.from(nodeHex.slice(2), "hex");
  }

  return bytes32Hex(node);
}

function ensContenthashFromIpfsCid(cidStr: string): `0x${string}` {
  const ipfsNsPrefix = Buffer.from([0xe3, 0x01]);
  let cid = CID.parse(cidStr.trim());
  if (cid.version === 0) cid = cid.toV1();
  const out = Buffer.concat([ipfsNsPrefix, Buffer.from(cid.bytes)]);
  return ("0x" + out.toString("hex")) as `0x${string}`;
}

async function readResolverContenthash(
  publicClient: ReturnType<typeof createPublicClient>,
  resolver: `0x${string}`,
  node: `0x${string}`,
) {
  try {
    return (await publicClient.readContract({
      address: resolver,
      abi: RESOLVER_ABI,
      functionName: "contenthash",
      args: [node],
    })) as `0x${string}`;
  } catch {
    return null;
  }
}

async function resolveNameWrapperAddress(publicClient: ReturnType<typeof createPublicClient>) {
  const fromEnv = (process.env.ENS_NAMEWRAPPER_ADDRESS || process.env.NAMEWRAPPER_ADDRESS || "").trim();
  if (fromEnv) return fromEnv as `0x${string}`;
  try {
    const node = ensNamehash("namewrapper.eth");
    const resolver = await publicClient.readContract({
      address: ENS_REGISTRY,
      abi: ENS_REGISTRY_ABI,
      functionName: "resolver",
      args: [node],
    });
    if (!resolver || resolver.toLowerCase() === ZERO_ADDR) return null;
    const addr = await publicClient.readContract({
      address: resolver,
      abi: ADDR_RESOLVER_ABI,
      functionName: "addr",
      args: [node],
    });
    if (!addr || addr.toLowerCase() === ZERO_ADDR) return null;
    return addr as `0x${string}`;
  } catch {
    return null;
  }
}

async function readNameWrapperOwner(
  publicClient: ReturnType<typeof createPublicClient>,
  wrapper: `0x${string}`,
  node: `0x${string}`,
) {
  try {
    return (await publicClient.readContract({
      address: wrapper,
      abi: NAMEWRAPPER_ABI,
      functionName: "ownerOf",
      args: [BigInt(node)],
    })) as `0x${string}`;
  } catch {
    return null;
  }
}

async function run(cmd: string, args: string[], cwd: string) {
  await new Promise<void>((resolvePromise, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: "inherit" });
    p.on("error", reject);
    p.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} ${args.join(" ")} failed with exit code ${code ?? "unknown"}`));
    });
  });
}

async function buildFrontend(template?: string | null) {
  const args = ["run", "build"];
  if (template) args.push(template);
  await run("bun", args, REPO_ROOT);
}

async function assertSingleFileBuild() {
  try {
    const s = await stat(DIST_APP_JS);
    if (s.isFile()) {
      throw new Error(
        "Build output includes dist/app.js. The deploy script uploads a single index.html.\n" +
          "Set INLINE_JS_MAX_BYTES higher or FORCE_EXTERNAL_JS=0 for a single-file build before deploying.",
      );
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

function joinKey(prefix: string, key: string) {
  const p = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!p) return key.replace(/^\/+/, "");
  return `${p}/${key.replace(/^\/+/, "")}`;
}

function resolveFilebasePrefix(appTag: string) {
  const fromEnv = (process.env.FILEBASE_BUCKET_KEY || "").trim();
  if (fromEnv) return fromEnv;
  const fallback = (process.env.ENS_NAME || appTag || "").trim();
  if (fallback) return fallback;
  return requiredEnv("FILEBASE_BUCKET_KEY");
}

async function uploadIndexHtmlToFilebase(appTag: string) {
  const bucket = requiredEnv("FILEBASE_BUCKET");
  const prefix = resolveFilebasePrefix(appTag);
  const endpoint = process.env.FILEBASE_ENDPOINT || "https://s3.filebase.com";
  const accessKeyId = requiredEnv("FILEBASE_ROOT_KEY");
  const secretAccessKey = requiredEnv("FILEBASE_ROOT_SECRET");

  const key = joinKey(prefix, "index.html");
  const body = await readFile(DIST_INDEX);

  const s3 = new S3Client({
    region: "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: "text/html; charset=utf-8",
    }),
  );

  let cid = "";
  let lastMetaKeys: string[] = [];
  for (let attempt = 1; attempt <= 30; attempt++) {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    const meta = head.Metadata ?? {};
    lastMetaKeys = Object.keys(meta);
    cid =
      meta.cid ||
      meta["ipfs-cid"] ||
      meta["ipfs-hash"] ||
      meta["ipfshash"] ||
      meta["x-amz-meta-cid"] ||
      "";
    if (cid) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  if (!cid) {
    throw new Error(
      `Uploaded ${bucket}/${key}, but could not find CID in object metadata after waiting.\n` +
        `Expected something like Metadata.cid. Received keys: ${lastMetaKeys.join(", ") || "(none)"}`,
    );
  }

  return { bucket, key, cid };
}

async function uploadIndexHtmlToArweave(wallet: Record<string, unknown>, meta: { appTag: string; appVersion: string }) {
  const gateway = parseArweaveGateway();
  const arweave = Arweave.init({
    host: gateway.host,
    port: gateway.port,
    protocol: gateway.protocol,
  });

  const address = await arweave.wallets.jwkToAddress(wallet as any);
  const data = await readFile(DIST_INDEX);
  const tx = await arweave.createTransaction({ data }, wallet as any);
  tx.addTag("Content-Type", "text/html; charset=utf-8");
  tx.addTag("App-Name", meta.appTag);
  tx.addTag("App-Version", meta.appVersion);

  await arweave.transactions.sign(tx, wallet as any);

  const uploader = await arweave.transactions.getUploader(tx);
  while (!uploader.isComplete) {
    await uploader.uploadChunk();
  }

  return { address, txId: tx.id, url: `${gateway.baseUrl}/${tx.id}` };
}

async function getArnsWalletAddress(wallet: Record<string, unknown>) {
  const arweave = Arweave.init({});
  return arweave.wallets.jwkToAddress(wallet as any);
}

function normalizeUndername(raw?: string) {
  const value = (raw || "").trim();
  return value ? value : "@";
}

function buildArnsFullName(name: string, undername: string) {
  return undername === "@" ? name : `${undername}_${name}`;
}

function sha256Hex(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchBytes(url: string) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Fetch ${url} failed with ${res.status} ${res.statusText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function verifyArweaveTxContent(opts: { txId: string; localPath: string }) {
  const gateway = parseArweaveGateway();
  const url = `${gateway.baseUrl}/${opts.txId}`;
  const localBytes = await readFile(opts.localPath);
  const localHash = sha256Hex(localBytes);

  let remoteHash = "";
  let fetchError = "";
  try {
    const remoteBytes = await fetchBytes(url);
    remoteHash = sha256Hex(remoteBytes);
  } catch (err: any) {
    fetchError = String(err?.message || err);
  }

  return { url, localHash, remoteHash, fetchError };
}

async function verifyArnsGatewayContent(opts: {
  name: string;
  undername: string;
  expectedTxId: string;
  localPath: string;
  network: "mainnet" | "testnet";
}) {
  const fullName = buildArnsFullName(opts.name, opts.undername);
  const ario = arioClientForNetwork(opts.network);
  let resolvedTxId = "";
  try {
    const resolved = await ario.resolveArNSName({ name: fullName });
    resolvedTxId = String((resolved as any)?.txId || "");
  } catch {
    // best-effort only
  }

  const gatewayDomain = process.env.ARNS_GATEWAY_DOMAIN || "arweave.net";
  const url = `https://${fullName}.${gatewayDomain}`;
  const localBytes = await readFile(opts.localPath);
  const localHash = sha256Hex(localBytes);

  let remoteHash = "";
  let fetchError = "";
  try {
    const remoteBytes = await fetchBytes(url);
    remoteHash = sha256Hex(remoteBytes);
  } catch (err: any) {
    fetchError = String(err?.message || err);
  }

  return {
    fullName,
    url,
    resolvedTxId,
    localHash,
    remoteHash,
    fetchError,
    expectedTxId: opts.expectedTxId,
  };
}

async function readArnsRecord(ant: ReturnType<typeof ANT.init>, undername: string) {
  try {
    return (await ant.getRecord({ undername })) as { transactionId?: string; ttlSeconds?: number };
  } catch {
    return null;
  }
}

async function updateArnsRecord(opts: {
  wallet: Record<string, unknown>;
  txId: string;
  name?: string;
  processId?: string;
  undername?: string;
  ttlSeconds: number;
  walletAddress?: string;
  appTag: string;
}): Promise<ArnsUpdateResult> {
  const network = parseArnsNetwork();
  const ario = arioClientForNetwork(network);

  let processId = opts.processId?.trim();
  const name = opts.name ? normalizeArnsName(opts.name) : "";
  if (!processId) {
    if (!name) throw new Error("ARNS_NAME or ARNS_PROCESS_ID is required to update ArNS.");
    const record = await ario.getArNSRecord({ name });
    if (!record?.processId) {
      throw new Error(`No ArNS processId found for "${name}".`);
    }
    processId = record.processId;
  }

  const walletAddress = (opts.walletAddress || (await getArnsWalletAddress(opts.wallet))).trim();
  const signer = new ArweaveSigner(opts.wallet as any);
  const ant = ANT.init({ signer, processId });
  const state = await ant.getState().catch(() => null);
  const owner = state?.Owner;
  const controllers = state?.Controllers ?? [];
  if (owner && walletAddress && owner.toLowerCase() !== walletAddress.toLowerCase()) {
    const isController = controllers.some((c) => c.toLowerCase() === walletAddress.toLowerCase());
    if (!isController) {
      throw new Error(
        `ArNS update requires the wallet to be the owner or a controller.\n` +
          `- Wallet: ${walletAddress}\n` +
          `- Owner:  ${owner}\n` +
          `- Controllers: ${controllers.join(", ") || "(none)"}`,
      );
    }
  }
  const tags = { tags: [{ name: "App-Name", value: opts.appTag }] };

  const undername = normalizeUndername(opts.undername);
  const existing = await readArnsRecord(ant, undername);
  if (existing?.transactionId && existing.transactionId === opts.txId) {
    return {
      processId,
      undername,
      skipped: true,
      transactionId: existing.transactionId,
    };
  }

  let id: string;
  if (undername === "@") {
    ({ id } = await ant.setBaseNameRecord(
      { transactionId: opts.txId, ttlSeconds: opts.ttlSeconds },
      tags,
    ));
  } else {
    ({ id } = await ant.setUndernameRecord(
      { undername, transactionId: opts.txId, ttlSeconds: opts.ttlSeconds },
      tags,
    ));
  }

  return { id, processId, undername, skipped: false };
}

async function maybeFundOnAnvil(publicClient: ReturnType<typeof createPublicClient>, address: string) {
  if (process.env.ANVIL_FUND_DEPLOYER !== "1") return;
  try {
    await publicClient.request({
      // @ts-expect-error - custom Anvil RPC method
      method: "anvil_setBalance",
      params: [address, "0x3635C9ADC5DEA00000"],
    });
  } catch {
    // Best-effort only.
  }
}

async function getCanonicalPublicResolver(publicClient: ReturnType<typeof createPublicClient>) {
  const resolverEthNode = ensNamehash("resolver.eth");
  const resolverForResolverEth = await publicClient.readContract({
    address: ENS_REGISTRY,
    abi: ENS_REGISTRY_ABI,
    functionName: "resolver",
    args: [resolverEthNode],
  });

  if (!resolverForResolverEth || resolverForResolverEth.toLowerCase() === ZERO_ADDR) {
    throw new Error(`ENS registry has no resolver set for resolver.eth (node ${resolverEthNode})`);
  }

  const publicResolver = await publicClient.readContract({
    address: resolverForResolverEth,
    abi: ADDR_RESOLVER_ABI,
    functionName: "addr",
    args: [resolverEthNode],
  });

  if (!publicResolver || publicResolver.toLowerCase() === ZERO_ADDR) {
    throw new Error(`resolver.eth has no addr record (node ${resolverEthNode}, resolver ${resolverForResolverEth})`);
  }

  return publicResolver;
}

async function updateEnsContenthash(opts: {
  name: string;
  cid: string;
  autoSwitchResolver?: boolean;
}): Promise<EnsUpdateResult> {
  const privateKey = requiredEnv("PRIVATE_KEY");
  const rpcUrl = resolveEnsRpcUrl();

  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const publicClient = createPublicClient({ transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account, transport: http(rpcUrl) });

  await maybeFundOnAnvil(publicClient, account.address);

  const normalizedName = normalizeEnsName(opts.name);
  const node = ensNamehash(normalizedName, true);
  const chainId = await publicClient.getChainId();
  const registryOwner = await publicClient.readContract({
    address: ENS_REGISTRY,
    abi: ENS_REGISTRY_ABI,
    functionName: "owner",
    args: [node],
  });
  const resolver = await publicClient.readContract({
    address: ENS_REGISTRY,
    abi: ENS_REGISTRY_ABI,
    functionName: "resolver",
    args: [node],
  });
  const nameWrapper = await resolveNameWrapperAddress(publicClient);
  const registryOwnerLower = registryOwner.toLowerCase();
  const accountLower = account.address.toLowerCase();
  const wrapperLower = nameWrapper ? nameWrapper.toLowerCase() : null;
  const isWrapped = Boolean(nameWrapper && wrapperLower && registryOwnerLower === wrapperLower);
  const wrappedOwner =
    isWrapped && nameWrapper ? await readNameWrapperOwner(publicClient, nameWrapper, node) : null;

  console.log(`ENS debug:`);
  console.log(`- RPC:      ${rpcUrl}`);
  console.log(`- Chain ID:  ${chainId}`);
  console.log(`- Name:      ${opts.name}`);
  if (normalizedName !== opts.name.trim()) {
    console.log(`- Normalized:${normalizedName}`);
  }
  console.log(`- Node:      ${node}`);
  console.log(`- Sender:    ${account.address}`);
  console.log(`- ENS owner: ${registryOwner}`);
  console.log(`- Resolver:  ${resolver}`);
  if (nameWrapper) {
    console.log(`- Wrapper:   ${nameWrapper}`);
  }
  if (wrappedOwner) {
    console.log(`- Wrapped owner: ${wrappedOwner}`);
  }

  if (isWrapped) {
    if (!wrappedOwner) {
      throw new Error(
        `ENS name "${opts.name}" appears to be wrapped (registry owner is NameWrapper).\n` +
          `Could not resolve the wrapped owner. Make sure namewrapper.eth resolves on your ENS RPC, or set ENS_NAMEWRAPPER_ADDRESS.\n` +
          `Registry owner: ${registryOwner}`,
      );
    }
    if (wrappedOwner.toLowerCase() !== accountLower) {
      throw new Error(
        `ENS name "${opts.name}" is wrapped. Registry owner is NameWrapper, but the wrapped owner is ${wrappedOwner}.\n` +
          `Use the wallet that owns the wrapped name, or transfer/unwrap it before deploying.`,
      );
    }
  } else if (registryOwnerLower !== accountLower) {
    let ownerIsContract = false;
    try {
      const code = await publicClient.getBytecode({ address: registryOwner as `0x${string}` });
      ownerIsContract = Boolean(code && code !== "0x");
    } catch {
      ownerIsContract = false;
    }
    if (ownerIsContract) {
      throw new Error(
        `ENS registry owner for "${opts.name}" is a contract (${registryOwner}), not your wallet.\n` +
          `If the name is wrapped, set ENS_NAMEWRAPPER_ADDRESS or use the wrapped owner wallet.\n` +
          `Otherwise, update records through the managing contract.`,
      );
    }
    throw new Error(
      `PRIVATE_KEY address (${account.address}) is not the ENS registry owner for ${opts.name}.\n` +
        `ENS registry owner is ${registryOwner} (node ${node}).\n` +
        `If the name is wrapped, set ENS_NAMEWRAPPER_ADDRESS or use the wallet that owns the wrapped name.`,
    );
  }

  const contenthash = ensContenthashFromIpfsCid(opts.cid);
  const autoSwitch = opts.autoSwitchResolver !== false;

  let targetResolver = resolver;
  if (!targetResolver || targetResolver.toLowerCase() === ZERO_ADDR) {
    if (!autoSwitch) {
      throw new Error(`ENS resolver not set for ${opts.name} (node ${node}).`);
    }
    targetResolver = await getCanonicalPublicResolver(publicClient);
    console.log(`Resolver not set; setting resolver to canonical PublicResolver: ${targetResolver}`);
    const setTx = await walletClient.writeContract({
      address: isWrapped && nameWrapper ? nameWrapper : ENS_REGISTRY,
      abi: isWrapped && nameWrapper ? NAMEWRAPPER_ABI : ENS_REGISTRY_ABI,
      functionName: "setResolver",
      args: [node, targetResolver],
    });
    const setReceipt = await publicClient.waitForTransactionReceipt({ hash: setTx });
    if (setReceipt.status !== "success") throw new Error(`ENS setResolver tx failed: ${setTx}`);
  }

  const ensureContenthash = async (resolverAddr: `0x${string}`) => {
    const existing = await readResolverContenthash(publicClient, resolverAddr, node);
    if (existing && existing.toLowerCase() === contenthash.toLowerCase()) {
      return { skipped: true, contenthash: existing };
    }

    const txHash = await walletClient.writeContract({
      address: resolverAddr,
      abi: RESOLVER_ABI,
      functionName: "setContenthash",
      args: [node, contenthash],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`ENS setContenthash tx failed: ${txHash}`);
    }
    const verify = await publicClient.readContract({
      address: resolverAddr,
      abi: RESOLVER_ABI,
      functionName: "contenthash",
      args: [node],
    });
    return { skipped: false, txHash, contenthash: verify };
  };

  let result: { skipped: boolean; txHash?: `0x${string}`; contenthash: `0x${string}` };
  try {
    result = await ensureContenthash(targetResolver);
  } catch (err: any) {
    if (!autoSwitch) throw err;

    const publicResolver = await getCanonicalPublicResolver(publicClient);
    if (targetResolver.toLowerCase() !== publicResolver.toLowerCase()) {
      console.log(`Current resolver rejected setContenthash; switching resolver to canonical PublicResolver…`);
      console.log(`- New resolver: ${publicResolver}`);

      const setTx = await walletClient.writeContract({
        address: isWrapped && nameWrapper ? nameWrapper : ENS_REGISTRY,
        abi: isWrapped && nameWrapper ? NAMEWRAPPER_ABI : ENS_REGISTRY_ABI,
        functionName: "setResolver",
        args: [node, publicResolver],
      });
      const setReceipt = await publicClient.waitForTransactionReceipt({ hash: setTx });
      if (setReceipt.status !== "success") {
        throw new Error(`ENS setResolver tx failed: ${setTx}`);
      }
      targetResolver = publicResolver;
    }

    result = await ensureContenthash(targetResolver);
  }

  return { txHash: result.txHash, resolver: targetResolver, contenthash: result.contenthash, skipped: result.skipped };
}

async function main() {
  await loadDotEnvIfPresent();
  const meta = await resolveAppMeta();

  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const templateArg = resolveTemplateArg(argv);
  const templateName = await resolveTemplateName(templateArg);
  const name = String(args.name || process.env.ENS_NAME || "").trim();
  const dryRun = Boolean(args["dry-run"] || process.env.DRY_RUN === "1");
  const skipEns = Boolean(args["skip-ens"] || process.env.SKIP_ENS === "1");
  const providedCid = args.cid ? String(args.cid) : String(process.env.IPFS_CID || "").trim();
  const noResolverSwitch = Boolean(args["no-resolver-switch"] || process.env.NO_RESOLVER_SWITCH === "1");

  console.log(`App: ${meta.appName} (${meta.appTag}@${meta.appVersion})`);
  console.log(`Building frontend…`);
  await buildFrontend(templateName);
  await assertSingleFileBuild();

  let cid = "";
  if (providedCid) {
    cid = providedCid;
    console.log(`Using provided CID (skipping Filebase upload): ${cid}`);
  } else {
    console.log(`Uploading dist/index.html to Filebase…`);
    const uploaded = await uploadIndexHtmlToFilebase(meta.appTag);
    cid = uploaded.cid;
    console.log(`Pinned on Filebase IPFS:`);
    console.log(`- Bucket: ${uploaded.bucket}`);
    console.log(`- Key:    ${uploaded.key}`);
    console.log(`- CID:    ${cid}`);
  }

  const arweaveKey = await loadArweaveKey();
  let arweaveTxId = "";
  let arweaveAddress = "";
  if (arweaveKey) {
    console.log(`Uploading dist/index.html to Arweave…`);
    const ar = await uploadIndexHtmlToArweave(arweaveKey, meta);
    arweaveTxId = ar.txId;
    arweaveAddress = ar.address;
    console.log(`Arweave published:`);
    console.log(`- Address: ${ar.address}`);
    console.log(`- Tx:      ${ar.txId}`);
    console.log(`- URL:     ${ar.url}`);
    const arweaveCheck = await verifyArweaveTxContent({
      txId: arweaveTxId,
      localPath: DIST_INDEX,
    });
    console.log(`Arweave tx check:`);
    console.log(`- URL:        ${arweaveCheck.url}`);
    if (arweaveCheck.fetchError) {
      console.log(`- Fetch:      ${arweaveCheck.fetchError}`);
    } else {
      console.log(`- Local SHA:  ${arweaveCheck.localHash}`);
      console.log(`- Remote SHA: ${arweaveCheck.remoteHash}`);
      if (arweaveCheck.remoteHash && arweaveCheck.localHash === arweaveCheck.remoteHash) {
        console.log(`- Match:      yes`);
      } else if (arweaveCheck.remoteHash) {
        console.log(`- Match:      no`);
      }
    }
    const arnsName = process.env.ARNS_NAME;
    const arnsProcessId = process.env.ARNS_PROCESS_ID;
    const arnsNetwork = parseArnsNetwork();
    if (arnsName || arnsProcessId) {
      console.log(`Updating ArNS record…`);
      const arns = await updateArnsRecord({
        wallet: arweaveKey,
        txId: arweaveTxId,
        name: arnsName,
        processId: arnsProcessId,
        undername: process.env.ARNS_UNDERNAME,
        ttlSeconds: parseArnsTtlSeconds(),
        walletAddress: arweaveAddress,
        appTag: meta.appTag,
      });
      if (arns.skipped) {
        console.log(`ArNS already up to date:`);
        console.log(`- Process:   ${arns.processId}`);
        console.log(`- Undername: ${arns.undername}`);
        console.log(`- Target:    ${arns.transactionId}`);
      } else {
        console.log(`ArNS updated:`);
        console.log(`- Process:   ${arns.processId}`);
        console.log(`- Undername: ${arns.undername}`);
        console.log(`- Tx:        ${arns.id}`);
        console.log(`- Target:    ${arweaveTxId}`);
      }
      if (arnsName) {
        const check = await verifyArnsGatewayContent({
          name: normalizeArnsName(arnsName),
          undername: normalizeUndername(process.env.ARNS_UNDERNAME),
          expectedTxId: arweaveTxId,
          localPath: DIST_INDEX,
          network: arnsNetwork,
        });
        console.log(`ArNS gateway check:`);
        console.log(`- Name:       ${check.fullName}`);
        console.log(`- URL:        ${check.url}`);
        if (check.resolvedTxId) {
          console.log(`- Resolved:   ${check.resolvedTxId}`);
        } else {
          console.log(`- Resolved:   (not found)`);
        }
        if (check.fetchError) {
          console.log(`- Fetch:      ${check.fetchError}`);
        } else {
          console.log(`- Local SHA:  ${check.localHash}`);
          console.log(`- Remote SHA: ${check.remoteHash}`);
          if (check.remoteHash && check.localHash === check.remoteHash) {
            console.log(`- Match:      yes`);
          } else if (check.remoteHash) {
            console.log(`- Match:      no`);
          }
        }
      }
    } else {
      console.log(`ArNS: ARNS_NAME/ARNS_PROCESS_ID not set; skipping.`);
    }
  } else {
    console.log(`Arweave: no ARWEAVE_KEY/ARWEAVE_KEYFILE/ARWEAVE_WALLET set; skipping.`);
  }

  if (dryRun || skipEns) {
    console.log(`Skipping ENS update (${dryRun ? "--dry-run" : "SKIP_ENS=1"}).`);
    return;
  }

  if (!name) {
    throw new Error("ENS_NAME (or --name) is required unless --skip-ens / SKIP_ENS=1 is set.");
  }

  console.log(`Updating ENS contenthash for ${name}…`);
  const { txHash, resolver, skipped } = await updateEnsContenthash({
    name,
    cid,
    autoSwitchResolver: !noResolverSwitch,
  });
  if (skipped) {
    console.log(`ENS already up to date:`);
    console.log(`- Resolver: ${resolver}`);
    console.log(`- Tx:       (no transaction needed)`);
  } else {
    console.log(`ENS updated:`);
    console.log(`- Resolver: ${resolver}`);
    console.log(`- Tx:       ${txHash}`);
  }
  console.log(`Done. (Your gateway URL should update once caches refresh.)`);
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
