import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createPublicClient, createWalletClient, http } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  decryptMessage,
  encryptMessage,
  generateKeyPair,
  serializePublicKey,
  type StoredKeyPair,
} from "../templates/web3/src/crypto";

const REPO_ROOT = resolve(import.meta.dir, "..");
const ARTIFACT_PATH = join(REPO_ROOT, "out", "Townsquare.sol", "Townsquare.json");
const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as const;
const MNEMONIC = "test test test test test test test test test test test junk";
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
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (buf) => {
      stderr += buf.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || `exit ${code}`}`));
    });
  });
}

async function startAnvil(foundryBinDir: string | null): Promise<AnvilProcess> {
  const port = await getAvailablePort();
  const chainId = 31337;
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
      String(chainId),
      "--mnemonic",
      MNEMONIC,
      "--accounts",
      "10",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );

  anvil.stderr.on("data", () => {
    // keep process alive
  });

  await waitForRpc(url);
  return { process: anvil, url, chainId };
}

async function loadContractArtifact() {
  const raw = await readFile(ARTIFACT_PATH, "utf8");
  const artifact = JSON.parse(raw) as { abi: unknown; bytecode: { object?: string } | string };
  const bytecode = typeof artifact.bytecode === "string" ? artifact.bytecode : artifact.bytecode?.object || "";
  if (!bytecode || bytecode === "0x") {
    throw new Error("Missing contract bytecode. Did forge build succeed?");
  }
  return { abi: artifact.abi, bytecode };
}

async function buildContract(foundryBinDir: string | null) {
  const env = {
    ...process.env,
    PATH: foundryBinDir ? `${foundryBinDir}:${process.env.PATH || ""}` : process.env.PATH,
  };
  const forge = foundryBinDir ? join(foundryBinDir, "forge") : "forge";
  await runCommand(forge, ["build", "--force"], { cwd: REPO_ROOT, env });
}

describe("Townsquare end-to-end on Anvil", () => {
  let anvil: AnvilProcess | null = null;
  let foundryBinDir: string | null = null;

  beforeAll(async () => {
    foundryBinDir = await resolveFoundryBinDir();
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
    anvil = await startAnvil(foundryBinDir);
    await buildContract(foundryBinDir);
  });

  afterAll(async () => {
    if (anvil?.process) {
      anvil.process.kill("SIGTERM");
    }
  });

  it(
    "deploys, posts, comments, votes, encrypts, and builds",
    async () => {
    if (!anvil) throw new Error("Anvil not started.");
    const { abi, bytecode } = await loadContractArtifact();

    const alice = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
    const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });

    const publicClient = createPublicClient({ transport: http(anvil.url) });
    const aliceWallet = createWalletClient({ account: alice, transport: http(anvil.url) });
    const bobWallet = createWalletClient({ account: bob, transport: http(anvil.url) });

    const deployHash = await aliceWallet.deployContract({ abi, bytecode, gas: TX_GAS });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
    const contractAddress = receipt.contractAddress as `0x${string}` | null;
    if (!contractAddress) throw new Error("Missing contract address after deploy.");

    const initialCount = (await publicClient.readContract({
      address: contractAddress,
      abi,
      functionName: "postCount",
    })) as bigint;
    expect(initialCount).toBe(0n);

    await expect(
      aliceWallet.writeContract({
        address: contractAddress,
        abi,
        functionName: "createPost",
        args: ["secret", true, bob.address],
      }),
    ).rejects.toThrow();

    const aliceKeys = (await generateKeyPair()) as StoredKeyPair;
    const bobKeys = (await generateKeyPair()) as StoredKeyPair;
    const alicePub = serializePublicKey(aliceKeys.publicJwk);
    const bobPub = serializePublicKey(bobKeys.publicJwk);

    await aliceWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "setEncryptionKey",
      args: [alicePub],
      gas: TX_GAS,
    });
    await bobWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "setEncryptionKey",
      args: [bobPub],
      gas: TX_GAS,
    });

    await aliceWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "createPost",
      args: ["hello world", false, ZERO_ADDR],
      gas: TX_GAS,
    });

    const encrypted = await encryptMessage("secret hello", aliceKeys, bobKeys.publicJwk);
    await aliceWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "createPost",
      args: [encrypted, true, bob.address],
      gas: TX_GAS,
    });

    await aliceWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "createComment",
      args: [1n, "first comment"],
      gas: TX_GAS,
    });

    await aliceWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "votePost",
      args: [1n, 1],
      gas: TX_GAS,
    });
    await bobWallet.writeContract({
      address: contractAddress,
      abi,
      functionName: "voteComment",
      args: [1n, 1],
      gas: TX_GAS,
    });

    const postCount = (await publicClient.readContract({
      address: contractAddress,
      abi,
      functionName: "postCount",
    })) as bigint;
    expect(postCount).toBe(2n);

    const post = (await publicClient.readContract({
      address: contractAddress,
      abi,
      functionName: "getPost",
      args: [2n],
    })) as readonly [
      bigint,
      `0x${string}`,
      bigint,
      boolean,
      `0x${string}`,
      bigint,
      string,
    ];
    expect(post[3]).toBe(true);
    expect(post[4].toLowerCase()).toBe(bob.address.toLowerCase());
    expect(post[6]).toBe(encrypted);

    const decrypted = await decryptMessage(encrypted, bobKeys, aliceKeys.publicJwk);
    expect(decrypted).toBe("secret hello");

    const [ids, authors, createdAts, isPrivates, tos, scores, contents] =
      (await publicClient.readContract({
        address: contractAddress,
        abi,
        functionName: "getPosts",
        args: [0n, 10n],
      })) as readonly [
        bigint[],
        `0x${string}`[],
        bigint[],
        boolean[],
        `0x${string}`[],
        bigint[],
        string[],
      ];
    expect(ids.length).toBe(2);
    expect(authors.length).toBe(2);
    expect(createdAts.length).toBe(2);
    expect(isPrivates.length).toBe(2);
    expect(tos.length).toBe(2);
    expect(scores.length).toBe(2);
    expect(contents.length).toBe(2);

    const [commentIds] = (await publicClient.readContract({
      address: contractAddress,
      abi,
      functionName: "getComments",
      args: [1n, 0n, 10n],
    })) as readonly [bigint[], bigint[], `0x${string}`[], bigint[], bigint[], string[]];
    expect(commentIds.length).toBe(1);

    const buildEnv = {
      ...process.env,
      APP_NAME: "Townsquare E2E",
      APP_DEFAULT_CHAIN_ID: String(anvil.chainId),
      APP_CHAINS_JSON: JSON.stringify([
        {
          id: anvil.chainId,
          name: "Anvil",
          rpcUrl: anvil.url,
          explorerUrl: "https://example.invalid",
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        },
      ]),
      TOWNSQUARE_ADDRESSES_JSON: JSON.stringify({ [String(anvil.chainId)]: contractAddress }),
      INLINE_JS_MAX_BYTES: "10000000",
      FORCE_EXTERNAL_JS: "0",
    };

    await runCommand("bun", ["run", "build", "web3"], { cwd: REPO_ROOT, env: buildEnv });
    const html = await readFile(join(REPO_ROOT, "dist", "index.html"), "utf8");
    expect(html).toContain(contractAddress);

      await expect(stat(join(REPO_ROOT, "dist", "app.js"))).rejects.toThrow();
    },
    60_000,
  );
});
