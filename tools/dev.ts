import { spawn } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createPublicClient, createWalletClient, http } from "viem";
import { mnemonicToAccount } from "viem/accounts";

const REPO_ROOT = join(import.meta.dir, "..");
const OUT_ARTIFACT = join(REPO_ROOT, "out", "Townsquare.sol", "Townsquare.json");
const DOTENV_LOCAL = join(REPO_ROOT, ".env.local");
const DEFAULT_TEMPLATE_PATH = join(REPO_ROOT, ".template.default");

const MNEMONIC = "test test test test test test test test test test test junk";
const CHAIN_ID = 31337;
const DEFAULT_PORT = 8545;
const TX_GAS = 6_000_000n;

type AnvilProcess = {
  process: ReturnType<typeof spawn>;
  url: string;
  chainId: number;
};

async function getAvailablePort() {
  const server = createServer();
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to find an open port.");
  }
  const port = address.port;
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  return port;
}

async function isPortAvailable(port: number) {
  const server = createServer();
  return new Promise<boolean>((resolvePromise) => {
    server.once("error", () => resolvePromise(false));
    server.once("listening", () => {
      server.close(() => resolvePromise(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function resolveAnvilPort() {
  const fromEnv = process.env.ANVIL_PORT ? Number(process.env.ANVIL_PORT) : null;
  if (fromEnv && Number.isFinite(fromEnv)) {
    if (await isPortAvailable(fromEnv)) return fromEnv;
    throw new Error(`ANVIL_PORT ${fromEnv} is not available.`);
  }
  if (await isPortAvailable(DEFAULT_PORT)) return DEFAULT_PORT;
  return getAvailablePort();
}

async function waitForRpc(url: string, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) {
        const json = (await res.json()) as { result?: string };
        if (json?.result) return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Anvil did not become ready at ${url}`);
}

async function resolveFoundryBinDir() {
  const candidates = [
    process.env.FOUNDRY_BIN,
    process.env.FOUNDRY_DIR ? join(process.env.FOUNDRY_DIR, "bin") : undefined,
    join(REPO_ROOT, ".foundry", "bin"),
    process.env.HOME ? join(process.env.HOME, ".foundry", "bin") : undefined,
  ].filter(Boolean) as string[];

  for (const dir of candidates) {
    try {
      const forgePath = join(dir, "forge");
      await stat(forgePath);
      return dir;
    } catch {
      // keep searching
    }
  }
  return null;
}

function commandExists(cmd: string, env?: Record<string, string | undefined>) {
  return new Promise<boolean>((resolvePromise) => {
    const child = spawn(cmd, ["--version"], { env, stdio: "ignore" });
    child.on("error", () => resolvePromise(false));
    child.on("exit", (code) => resolvePromise(code === 0));
  });
}

function runCommand(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} ${args.join(" ")} failed with exit code ${code ?? "unknown"}`));
    });
  });
}

async function startAnvil(foundryBinDir: string | null): Promise<AnvilProcess> {
  const port = await resolveAnvilPort();
  const url = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PATH: foundryBinDir ? `${foundryBinDir}:${process.env.PATH || ""}` : process.env.PATH,
  };

  const anvil = spawn(
    foundryBinDir ? join(foundryBinDir, "anvil") : "anvil",
    [
      "--port",
      String(port),
      "--chain-id",
      String(CHAIN_ID),
      "--mnemonic",
      MNEMONIC,
      "--accounts",
      "10",
    ],
    { env, stdio: "inherit" },
  );

  await waitForRpc(url);
  return { process: anvil, url, chainId: CHAIN_ID };
}

async function buildContract(foundryBinDir: string | null) {
  const env = {
    ...process.env,
    PATH: foundryBinDir ? `${foundryBinDir}:${process.env.PATH || ""}` : process.env.PATH,
  };
  const forge = foundryBinDir ? join(foundryBinDir, "forge") : "forge";
  await runCommand(forge, ["build", "--force"], { cwd: REPO_ROOT, env });
}

async function loadContractArtifact() {
  const raw = await readFile(OUT_ARTIFACT, "utf8");
  const artifact = JSON.parse(raw) as { abi: unknown; bytecode: { object?: string } | string };
  const bytecode = typeof artifact.bytecode === "string" ? artifact.bytecode : artifact.bytecode?.object || "";
  if (!bytecode || bytecode === "0x") {
    throw new Error("Missing contract bytecode. Did forge build succeed?");
  }
  return { abi: artifact.abi, bytecode };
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

async function resolveDevTemplate() {
  return (await readDefaultTemplate()) || "web3";
}

async function writeLocalEnv(opts: { rpcUrl: string; contractAddress: string }) {
  const chainConfig = [
    {
      id: CHAIN_ID,
      name: "Anvil",
      rpcUrl: opts.rpcUrl,
      explorerUrl: "https://example.invalid",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    },
  ];

  const lines = [
    "# Auto-generated by bun run dev",
    `APP_NAME="Townsquare Local"`,
    `APP_TAG="townsquare-local"`,
    `APP_DESCRIPTION="Local Townsquare dev build on Anvil."`,
    `APP_DEFAULT_CHAIN_ID=${CHAIN_ID}`,
    `APP_CHAINS_JSON='${JSON.stringify(chainConfig)}'`,
    `TOWNSQUARE_ADDRESSES_JSON='${JSON.stringify({ [String(CHAIN_ID)]: opts.contractAddress })}'`,
    `ENS_RPC_URL=""`,
    `ENS_CHAIN_ID=1`,
    `INLINE_JS_MAX_BYTES=10000000`,
    `FORCE_EXTERNAL_JS=0`,
    "",
  ];

  await writeFile(DOTENV_LOCAL, lines.join("\n"), "utf8");
}

async function buildFrontend(template: string) {
  await runCommand("bun", ["run", "build", template], { cwd: REPO_ROOT, env: process.env });
}

async function main() {
  const foundryBinDir = await resolveFoundryBinDir();
  const env = {
    ...process.env,
    PATH: foundryBinDir ? `${foundryBinDir}:${process.env.PATH || ""}` : process.env.PATH,
  };
  const forgeCmd = foundryBinDir ? join(foundryBinDir, "forge") : "forge";
  const anvilCmd = foundryBinDir ? join(foundryBinDir, "anvil") : "anvil";
  const hasForge = await commandExists(forgeCmd, env);
  const hasAnvil = await commandExists(anvilCmd, env);
  if (!hasForge || !hasAnvil) {
    throw new Error(
      "Foundry not found. Install it or set FOUNDRY_BIN/FOUNDRY_DIR.\n" +
        "Docs: https://book.getfoundry.sh/getting-started/installation",
    );
  }

  console.log("Starting Anvil...");
  const anvil = await startAnvil(foundryBinDir);
  console.log(`Anvil running at ${anvil.url} (chainId ${anvil.chainId}).`);

  await buildContract(foundryBinDir);
  const { abi, bytecode } = await loadContractArtifact();

  const deployer = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
  const publicClient = createPublicClient({ transport: http(anvil.url) });
  const walletClient = createWalletClient({ account: deployer, transport: http(anvil.url) });

  console.log("Deploying Townsquare...");
  const deployHash = await walletClient.deployContract({ abi, bytecode, gas: TX_GAS });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
  const contractAddress = receipt.contractAddress as `0x${string}` | null;
  if (!contractAddress) {
    throw new Error("Missing contract address after deploy.");
  }
  console.log(`Townsquare deployed at ${contractAddress}.`);

  await writeLocalEnv({ rpcUrl: anvil.url, contractAddress });
  console.log(`Wrote ${DOTENV_LOCAL}.`);

  const templateName = await resolveDevTemplate();
  await buildFrontend(templateName);
  console.log("Frontend built.");

  console.log("\nManual flow:");
  console.log(`- Anvil: ${anvil.url}`);
  console.log(`- Contract: ${contractAddress}`);
  console.log(`- Preview: bun run preview ${templateName}`);
  console.log("Press Ctrl+C to stop Anvil.");

  const stop = () => {
    anvil.process.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await new Promise(() => {});
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
