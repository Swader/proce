import { Effect } from "effect";
import { BrandedAbi, Hex } from "@tevm/voltaire";
import {
  HttpProviderFetch,
  getEnsName,
  readContract,
} from "voltaire-effect";
import { getAppConfig, type ChainConfig } from "./config";
import {
  decryptMessage,
  encryptMessage,
  generateKeyPair,
  isEncryptedPayload,
  loadLocalKeyPair,
  parsePublicKey,
  saveLocalKeyPair,
  serializePublicKey,
  type StoredKeyPair,
} from "./crypto";
import { TOWNSQUARE_ABI } from "./townsquareAbi";

type Post = {
  id: number;
  author: `0x${string}`;
  createdAt: number;
  isPrivate: boolean;
  to: `0x${string}`;
  score: number;
  content: string;
};

type Comment = {
  id: number;
  postId: number;
  author: `0x${string}`;
  createdAt: number;
  score: number;
  content: string;
};

type TabId = "feed" | "inbox" | "compose" | "profile" | "help";

type WalletProvider = {
  info: Eip6963ProviderInfo;
  provider: Eip1193Provider;
};

const app = document.querySelector<HTMLDivElement>("#app");

if (!app) {
  throw new Error("Missing #app container.");
}

const appRoot = app;

const config = getAppConfig();

const WALLET_UUID_KEY = "walletProviderUuid";
const WALLET_RDNS_KEY = "walletProviderRdns";
const LOCAL_MAX_PRIORITY_FEE = 1_000_000_000n;
const LOCAL_MAX_FEE = 2_000_000_000n;
let walletListenerCleanup: (() => void) | null = null;

const state = {
  chainId: config.defaultChainId,
  tab: "feed" as TabId,
  account: null as `0x${string}` | null,
  walletChainId: null as number | null,
  walletProvider: null as Eip1193Provider | null,
  walletProviderInfo: null as Eip6963ProviderInfo | null,
  walletProviders: [] as WalletProvider[],
  walletModalOpen: false,
  posts: [] as Post[],
  comments: new Map<number, Comment[]>(),
  expandedComments: new Set<number>(),
  revealedComments: new Set<number>(),
  loadingPosts: false,
  loadingComments: new Set<number>(),
  totalPosts: 0,
  status: "",
  error: "",
  page: 0,
  pageSize: 8,
  ensCache: new Map<string, string | null>(),
  ensPending: new Set<string>(),
  publicKeyCache: new Map<string, string | null>(),
  publicKeyPending: new Set<string>(),
  decryptedCache: new Map<number, string>(),
  localKeyPair: loadLocalKeyPair(),
  onChainKey: null as string | null,
  submittingPost: false,
};

function refreshLocalKeyPair() {
  state.localKeyPair = loadLocalKeyPair(state.account ?? undefined);
  state.decryptedCache.clear();
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const HIDDEN_COMMENT_SCORE = -3;

const formatAddress = (addr: string) =>
  addr.length > 10 ? `[${addr.slice(0, 6)}…${addr.slice(-4)}]` : `[${addr}]`;

const toDateTime = (timestamp: number) => {
  if (!timestamp) return "unknown";
  const iso = new Date(timestamp * 1000).toISOString();
  return iso.replace("T", " :: ").replace(/\.\d+Z$/, "");
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForReceipt(chain: ChainConfig, hash: `0x${string}`, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(chain.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getTransactionReceipt",
          params: [hash],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { result?: unknown };
        if (json?.result) return json.result;
      }
    } catch {
      // retry
    }
    await delay(1000);
  }
  return null;
}

const chainById = (id: number) => config.chains.find((chain) => chain.id === id) ?? config.chains[0];

const getContractAddress = (chainId: number) => config.townsquareAddresses[String(chainId)] || null;

const explorerForAddress = (chain: ChainConfig, address: string) =>
  `${chain.explorerUrl.replace(/\/$/, "")}/address/${address}`;

const explorerForTx = (chain: ChainConfig, hash: string) =>
  `${chain.explorerUrl.replace(/\/$/, "")}/tx/${hash}`;

const setStatus = (message: string) => {
  state.status = message;
  if (message) state.error = "";
  render();
};

const setError = (message: string) => {
  state.error = message;
  if (message) state.status = "";
  render();
};

const clearFlash = () => {
  state.status = "";
  state.error = "";
};

type AnyEffect<T> = Effect.Effect<T, unknown, unknown>;

const readFromChain = async <T,>(chain: ChainConfig, program: AnyEffect<T>) =>
  Effect.runPromise(
    program.pipe(Effect.provide(HttpProviderFetch(chain.rpcUrl))) as Effect.Effect<T, unknown, never>,
  );

const readFromRpc = async <T,>(rpcUrl: string, program: AnyEffect<T>) =>
  Effect.runPromise(
    program.pipe(Effect.provide(HttpProviderFetch(rpcUrl))) as Effect.Effect<T, unknown, never>,
  );

const readTownsquare = async <T,>(chain: ChainConfig, functionName: string, args: readonly unknown[] = []) => {
  const address = getContractAddress(chain.id);
  if (!address) {
    throw new Error("Townsquare contract not configured for this chain.");
  }
  const program = readContract({
    address: address as `0x${string}`,
    abi: TOWNSQUARE_ABI,
    functionName: functionName as any,
    args: args as any,
  }) as unknown as AnyEffect<T>;
  return readFromChain(chain, program);
};

type WalletTxOptions = {
  value?: bigint;
  gas?: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
};

const toRpcHex = (value?: bigint) =>
  value === undefined ? undefined : (Hex.fromBigInt(value) as `0x${string}`);

async function sendWalletTransaction(tx: { to: `0x${string}`; data: `0x${string}` } & WalletTxOptions) {
  const provider = getActiveProvider();
  if (!provider) throw new Error("No wallet provider connected.");
  if (!state.account) throw new Error("Connect a wallet to continue.");

  const payload: Record<string, unknown> = {
    from: state.account,
    to: tx.to,
    data: tx.data,
  };
  const value = toRpcHex(tx.value);
  const gas = toRpcHex(tx.gas);
  const gasPrice = toRpcHex(tx.gasPrice);
  const maxFeePerGas = toRpcHex(tx.maxFeePerGas);
  const maxPriorityFeePerGas = toRpcHex(tx.maxPriorityFeePerGas);
  if (value) payload.value = value;
  if (gas) payload.gas = gas;
  if (gasPrice) payload.gasPrice = gasPrice;
  if (maxFeePerGas) payload.maxFeePerGas = maxFeePerGas;
  if (maxPriorityFeePerGas) payload.maxPriorityFeePerGas = maxPriorityFeePerGas;

  const hash = (await provider.request({
    method: "eth_sendTransaction",
    params: [payload],
  })) as `0x${string}`;
  return hash;
}

async function sendTownsquareTx(
  chain: ChainConfig,
  functionName: string,
  args: readonly unknown[],
  options: WalletTxOptions,
) {
  const address = getContractAddress(chain.id);
  if (!address) {
    throw new Error("No Townsquare contract address configured for this chain.");
  }
  const data = BrandedAbi.encodeFunction(
    TOWNSQUARE_ABI as unknown as BrandedAbi.Abi,
    functionName,
    args,
  ) as `0x${string}`;
  return sendWalletTransaction({ to: address as `0x${string}`, data, ...options });
}

const buildWriteOptions = (chain: ChainConfig) => {
  const isLocal =
    chain.id === 31337 ||
    chain.name.toLowerCase() === "anvil" ||
    chain.rpcUrl.includes("127.0.0.1") ||
    chain.rpcUrl.includes("localhost");
  if (!isLocal) return {};
  return {
    maxPriorityFeePerGas: LOCAL_MAX_PRIORITY_FEE,
    maxFeePerGas: LOCAL_MAX_FEE,
  };
};

function getActiveProvider() {
  const injected = window.ethereum as unknown as Eip1193Provider | undefined;
  return state.walletProvider ?? injected ?? null;
}

function setActiveProvider(provider: Eip1193Provider, info?: Eip6963ProviderInfo) {
  state.walletProvider = provider;
  if (info) state.walletProviderInfo = info;
}

function attachWalletEvents(provider: Eip1193Provider | null) {
  if (walletListenerCleanup) {
    walletListenerCleanup();
    walletListenerCleanup = null;
  }
  if (!provider?.on) return;

  const handleAccounts = (accounts: unknown) => {
    const list = Array.isArray(accounts) ? accounts : [];
    state.account = (list[0] || null) as `0x${string}` | null;
    refreshLocalKeyPair();
    void fetchOnChainKey();
    render();
  };
  const handleChain = (chainId: unknown) => {
    if (typeof chainId === "string") {
      state.walletChainId = Number.parseInt(chainId, 16);
    }
    render();
  };

  provider.on("accountsChanged", handleAccounts);
  provider.on("chainChanged", handleChain);
  walletListenerCleanup = () => {
    provider.removeListener?.("accountsChanged", handleAccounts);
    provider.removeListener?.("chainChanged", handleChain);
  };
}

function disconnectWalletLocal() {
  state.account = null;
  state.walletChainId = null;
  state.walletProvider = null;
  state.walletProviderInfo = null;
  state.onChainKey = null;
  state.decryptedCache.clear();
  state.publicKeyCache.clear();
  state.publicKeyPending.clear();
  refreshLocalKeyPair();
  localStorage.removeItem(WALLET_UUID_KEY);
  localStorage.removeItem(WALLET_RDNS_KEY);
  if (walletListenerCleanup) {
    walletListenerCleanup();
    walletListenerCleanup = null;
  }
  render();
}

function registerWalletProvider(detail: Eip6963ProviderDetail) {
  if (!detail?.info?.uuid || !detail.provider) return;
  if (state.walletProviders.some((p) => p.info.uuid === detail.info.uuid)) return;
  state.walletProviders.push({ info: detail.info, provider: detail.provider });

  const storedUuid = localStorage.getItem(WALLET_UUID_KEY);
  if (storedUuid && storedUuid === detail.info.uuid) {
    setActiveProvider(detail.provider, detail.info);
    attachWalletEvents(detail.provider);
    void trySilentRehydrate(detail.provider);
  }
  render();
}

function requestWalletProviders() {
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

async function requestWalletAccess(provider: Eip1193Provider) {
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  const chainIdHex = (await provider.request({ method: "eth_chainId" })) as string;
  return {
    accounts,
    chainId: Number.parseInt(chainIdHex, 16),
  };
}

async function getWalletState(provider: Eip1193Provider) {
  const accounts = (await provider.request({ method: "eth_accounts" })) as string[];
  const chainIdHex = (await provider.request({ method: "eth_chainId" })) as string;
  return {
    accounts,
    chainId: Number.parseInt(chainIdHex, 16),
  };
}

async function switchWalletChain(chain: ChainConfig) {
  const provider = getActiveProvider();
  if (!provider) throw new Error("No wallet provider connected.");
  setActiveProvider(provider);
  const chainIdHex = `0x${chain.id.toString(16)}`;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: chainIdHex }],
    });
  } catch (err: any) {
    if (err?.code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: chainIdHex,
            chainName: chain.name,
            nativeCurrency: chain.nativeCurrency,
            rpcUrls: [chain.rpcUrl],
            blockExplorerUrls: [chain.explorerUrl],
          },
        ],
      });
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: chainIdHex }],
      });
      return;
    }
    throw err;
  }
}

async function ensureWalletOnChain(chain: ChainConfig) {
  if (!state.account) return;
  if (state.walletChainId === chain.id) return;
  await switchWalletChain(chain);
  state.walletChainId = chain.id;
}

async function trySilentRehydrate(provider: Eip1193Provider) {
  try {
    const { accounts, chainId } = await getWalletState(provider);
    if (accounts?.length) {
      state.account = (accounts[0] || null) as `0x${string}` | null;
      state.walletChainId = chainId ?? null;
      refreshLocalKeyPair();
      await fetchOnChainKey();
    }
  } catch {
    // ignore
  }
}

async function connectWallet(provider?: Eip1193Provider, info?: Eip6963ProviderInfo) {
  clearFlash();
  const selected = provider ?? getActiveProvider();
  if (!selected) {
    setError("No wallet provider detected.");
    return;
  }

  setActiveProvider(selected, info);
  if (info?.uuid) localStorage.setItem(WALLET_UUID_KEY, info.uuid);
  if (info?.rdns) localStorage.setItem(WALLET_RDNS_KEY, info.rdns);
  attachWalletEvents(selected);

  try {
    const { accounts, chainId } = await requestWalletAccess(selected);
    state.account = (accounts[0] || null) as `0x${string}` | null;
    state.walletChainId = chainId ?? null;
    refreshLocalKeyPair();
    state.walletModalOpen = false;
    await fetchOnChainKey();
    render();
  } catch (err: any) {
    setError(err?.message || "Wallet connection failed.");
  }
}

async function resolveEnsName(address: `0x${string}`) {
  if (state.ensCache.has(address)) return state.ensCache.get(address);
  if (state.ensPending.has(address)) return null;
  if (!config.ens.rpcUrl) {
    state.ensCache.set(address, null);
    return null;
  }
  state.ensPending.add(address);

  try {
    const program = getEnsName({ address }) as unknown as AnyEffect<string | null>;
    const name = await readFromRpc(config.ens.rpcUrl, program);
    state.ensCache.set(address, name);
  } catch {
    state.ensCache.set(address, null);
  } finally {
    state.ensPending.delete(address);
    render();
  }
  return state.ensCache.get(address);
}

async function fetchOnChainKey() {
  if (!state.account) {
    state.onChainKey = null;
    return;
  }
  try {
    const chain = chainById(state.chainId);
    const key = await readTownsquare<string>(chain, "encryptionKeys", [state.account]);
    state.onChainKey = key || null;
    if (state.account) {
      state.publicKeyCache.set(state.account, key || null);
    }
  } catch {
    state.onChainKey = null;
  }
}

async function fetchPublicKey(address: `0x${string}`) {
  if (state.publicKeyCache.has(address)) return state.publicKeyCache.get(address);
  if (state.publicKeyPending.has(address)) return null;
  state.publicKeyPending.add(address);
  try {
    const chain = chainById(state.chainId);
    const key = await readTownsquare<string>(chain, "encryptionKeys", [address]);
    state.publicKeyCache.set(address, key || null);
  } catch {
    state.publicKeyCache.set(address, null);
  } finally {
    state.publicKeyPending.delete(address);
    render();
  }
  return state.publicKeyCache.get(address);
}

async function fetchPosts() {
  clearFlash();
  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    state.posts = [];
    state.totalPosts = 0;
    setError("No Townsquare contract address configured for this chain.");
    return;
  }

  state.loadingPosts = true;
  render();

  try {
    const total = await readTownsquare<bigint>(chain, "postCount");
    const totalCount = Number(total);
    state.totalPosts = totalCount;
    const maxItems = (state.page + 1) * state.pageSize;
    const offset = Math.max(totalCount - maxItems, 0);
    const limit = totalCount - offset;
    if (limit <= 0) {
      state.posts = [];
      state.loadingPosts = false;
      render();
      return;
    }

    const result = await readTownsquare<
      [bigint[], `0x${string}`[], bigint[], boolean[], `0x${string}`[], bigint[], string[]]
    >(chain, "getPosts", [BigInt(offset), BigInt(limit)]);
    const [ids, authors, createdAts, privates, tos, scores, contents] =
      result ?? [[], [], [], [], [], [], []];

    const posts = ids.map((id, index) => ({
      id: Number(id),
      author: authors[index],
      createdAt: Number(createdAts[index]),
      isPrivate: privates[index],
      to: tos[index],
      score: Number(scores[index]),
      content: contents[index],
    }));

    state.posts = posts.reverse();
  } catch (err: any) {
    state.totalPosts = 0;
    setError(err?.message || "Failed to load posts.");
  } finally {
    state.loadingPosts = false;
    render();
  }
}

async function fetchComments(postId: number) {
  if (state.loadingComments.has(postId)) return;
  state.loadingComments.add(postId);
  render();

  try {
    const chain = chainById(state.chainId);
    const result = await readTownsquare<
      [bigint[], bigint[], `0x${string}`[], bigint[], bigint[], string[]]
    >(chain, "getComments", [BigInt(postId), 0n, 50n]);
    const [ids, postIds, authors, createdAts, scores, contents] = result ?? [[], [], [], [], [], []];
    const comments = ids.map((id, index) => ({
      id: Number(id),
      postId: Number(postIds[index]),
      author: authors[index],
      createdAt: Number(createdAts[index]),
      score: Number(scores[index]),
      content: contents[index],
    }));
    state.comments.set(postId, comments);
  } catch {
    state.comments.set(postId, []);
  } finally {
    state.loadingComments.delete(postId);
    render();
  }
}

async function createPostFromForm(form: HTMLFormElement) {
  clearFlash();
  const content = (form.querySelector("textarea[name='content']") as HTMLTextAreaElement)?.value.trim();
  const isPrivate = (form.querySelector("input[name='isPrivate']") as HTMLInputElement)?.checked ?? false;
  const toValue = (form.querySelector("input[name='to']") as HTMLInputElement)?.value.trim() || "";
  const toRaw = toValue || ZERO_ADDRESS;
  const hasRecipient = toRaw.toLowerCase() !== ZERO_ADDRESS.toLowerCase();

  if (!state.account) {
    setError("Connect a wallet to post.");
    return;
  }
  if (!content) {
    setError("Message content is required.");
    return;
  }
  if (hasRecipient && !/^0x[a-fA-F0-9]{40}$/.test(toRaw)) {
    setError("Recipient address must be a valid 0x address.");
    return;
  }
  if (isPrivate && !hasRecipient) {
    setError("Recipient address is required for private posts.");
    return;
  }

  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }
  const writeOptions = buildWriteOptions(chain);

  let payload = content;
  if (isPrivate) {
    if (!state.localKeyPair) {
      setError("Generate or import an encryption key before sending private posts.");
      return;
    }

    await fetchOnChainKey();
    if (!state.onChainKey) {
      setError("Publish your public encryption key on-chain before sending private posts.");
      return;
    }

    const recipientKeyRaw = await fetchPublicKey(toRaw as `0x${string}`);
    if (!recipientKeyRaw) {
      setError("Recipient has not published an encryption key.");
      return;
    }
    const recipientKey = parsePublicKey(recipientKeyRaw);
    if (!recipientKey) {
      setError("Recipient encryption key is invalid.");
      return;
    }
    payload = await encryptMessage(content, state.localKeyPair, recipientKey);
  }

  try {
    state.submittingPost = true;
    render();
    await ensureWalletOnChain(chain);
    const hash = await sendTownsquareTx(
      chain,
      "createPost",
      [payload, isPrivate, toRaw as `0x${string}`],
      writeOptions,
    );
    form.reset();
    const receipt = await waitForReceipt(chain, hash as `0x${string}`);
    await fetchPosts();
    setStatus(
      receipt
        ? `Post confirmed: ${explorerForTx(chain, String(hash))}`
        : `Post submitted: ${explorerForTx(chain, String(hash))}`,
    );
  } catch (err: any) {
    setError(err?.message || "Failed to submit post.");
  } finally {
    state.submittingPost = false;
    render();
  }
}

async function createCommentFromForm(form: HTMLFormElement, postId: number) {
  clearFlash();
  const content = (form.querySelector("textarea[name='comment']") as HTMLTextAreaElement)?.value.trim();

  if (!state.account) {
    setError("Connect a wallet to comment.");
    return;
  }
  if (!content) {
    setError("Comment cannot be empty.");
    return;
  }

  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }
  const writeOptions = buildWriteOptions(chain);

  try {
    await ensureWalletOnChain(chain);
    await sendTownsquareTx(chain, "createComment", [BigInt(postId), content], writeOptions);
    form.reset();
    await fetchComments(postId);
  } catch (err: any) {
    setError(err?.message || "Failed to submit comment.");
  }
}

async function votePost(postId: number, direction: 1 | -1) {
  clearFlash();
  if (!state.account) {
    setError("Connect a wallet to vote.");
    return;
  }
  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }
  const writeOptions = buildWriteOptions(chain);
  try {
    await ensureWalletOnChain(chain);
    await sendTownsquareTx(chain, "votePost", [BigInt(postId), BigInt(direction)], writeOptions);
    await fetchPosts();
  } catch (err: any) {
    setError(err?.message || "Failed to vote.");
  }
}

async function voteComment(commentId: number, direction: 1 | -1) {
  clearFlash();
  if (!state.account) {
    setError("Connect a wallet to vote.");
    return;
  }
  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }
  const writeOptions = buildWriteOptions(chain);
  try {
    await ensureWalletOnChain(chain);
    await sendTownsquareTx(chain, "voteComment", [BigInt(commentId), BigInt(direction)], writeOptions);
    const postId = state.posts.find((post) =>
      (state.comments.get(post.id) || []).some((comment) => comment.id === commentId),
    )?.id;
    if (postId) await fetchComments(postId);
  } catch (err: any) {
    setError(err?.message || "Failed to vote.");
  }
}

async function publishEncryptionKey(rawKey: string) {
  clearFlash();
  if (!state.account) {
    setError("Connect a wallet to publish a key.");
    return;
  }

  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }
  const writeOptions = buildWriteOptions(chain);

  try {
    await ensureWalletOnChain(chain);
    await sendTownsquareTx(chain, "setEncryptionKey", [rawKey], writeOptions);
    state.onChainKey = rawKey;
    if (state.account) {
      state.publicKeyCache.set(state.account, rawKey);
    }
    setStatus("Public key stored on-chain.");
  } catch (err: any) {
    setError(err?.message || "Failed to publish key.");
  }
}

function displayName(address: `0x${string}`) {
  if (state.ensCache.has(address)) {
    const name = state.ensCache.get(address);
    return name ? `${name} ${formatAddress(address)}` : formatAddress(address);
  }
  void resolveEnsName(address);
  return formatAddress(address);
}

function renderPostContent(post: Post, chain: ChainConfig) {
  if (!post.isPrivate) {
    return post.content;
  }

  if (!state.account || post.to.toLowerCase() !== state.account.toLowerCase()) {
    return "Private post. Connect the recipient wallet to view.";
  }

  if (state.decryptedCache.has(post.id)) {
    return state.decryptedCache.get(post.id) ?? "Encrypted message.";
  }

  if (!state.localKeyPair) {
    return "Encrypted message. Import or generate a local key to decrypt.";
  }

  if (!isEncryptedPayload(post.content)) {
    return post.content;
  }

  void (async () => {
    const senderKeyRaw = await fetchPublicKey(post.author);
    if (!senderKeyRaw) return;
    const senderKey = parsePublicKey(senderKeyRaw);
    if (!senderKey) return;
    try {
      const decrypted = await decryptMessage(post.content, state.localKeyPair as StoredKeyPair, senderKey);
      state.decryptedCache.set(post.id, decrypted);
      render();
    } catch {
      state.decryptedCache.set(post.id, "Failed to decrypt message.");
      render();
    }
  })();

  return "Decrypting private message…";
}

function renderPosts(chain: ChainConfig, posts: Post[]) {
  if (state.loadingPosts) {
    return `<div class="panel">Loading posts…</div>`;
  }

  if (!posts.length) {
    return `<div class="panel">No posts yet.</div>`;
  }

  const loadMore =
    state.posts.length < state.totalPosts
      ? `<div class="load-more"><button data-action="load-more">Load more</button></div>`
      : "";

  return (
    posts
    .map((post) => {
      const authorName = displayName(post.author);
      const content = renderPostContent(post, chain);
      const isInbox = state.tab === "inbox";
      const commentOpen = state.expandedComments.has(post.id);
      const comments = state.comments.get(post.id) || [];
      const commentsLoading = state.loadingComments.has(post.id);
      const commentsHtml = commentOpen
        ? `
          <div class="comments">
            <div class="comment-list">
              ${
                commentsLoading
                  ? "<p>Loading comments…</p>"
                  : comments.length
                    ? comments.map(renderComment).join("")
                    : "<p>No comments yet.</p>"
              }
            </div>
            <form data-form="comment" data-post-id="${post.id}">
              <textarea name="comment" rows="2" placeholder="Write a comment..."></textarea>
              <button type="submit">Comment</button>
            </form>
          </div>
        `
        : "";

      return `
        <article class="post">
          <header>
            <div class="post-meta">
              <a href="${explorerForAddress(chain, post.author)}" target="_blank" rel="noreferrer">
                ${authorName}
              </a>
              <span>• ${toDateTime(post.createdAt)}</span>
              ${post.isPrivate ? `<span class="pill">${isInbox ? "Private inbox" : "Private"}</span>` : ""}
            </div>
            <div class="score">Score :: ${post.score}</div>
          </header>
          <div class="post-content">${content}</div>
          <div class="actions">
            <button data-action="vote-post" data-direction="1" data-post-id="${post.id}">▲ Upvote</button>
            <button data-action="vote-post" data-direction="-1" data-post-id="${post.id}">▼ Downvote</button>
            <button data-action="toggle-comments" data-post-id="${post.id}">
              ${commentOpen ? "Hide" : "Show"} comments
            </button>
          </div>
          ${commentsHtml}
        </article>
      `;
    })
    .join("") + loadMore
  );
}

function renderComment(comment: Comment) {
  const chain = chainById(state.chainId);
  const authorName = displayName(comment.author);
  const isHidden =
    comment.score <= HIDDEN_COMMENT_SCORE && !state.revealedComments.has(comment.id);

  if (isHidden) {
    return `
    <div class="comment hidden">
      <div class="comment-meta">
        <a href="${explorerForAddress(chain, comment.author)}" target="_blank" rel="noreferrer">
          ${authorName}
        </a>
        <span>• ${toDateTime(comment.createdAt)}</span>
        <span class="score">Score :: ${comment.score}</span>
      </div>
      <div class="comment-content muted">Comment hidden (score ${comment.score}).</div>
      <div class="actions">
        <button data-action="show-comment" data-comment-id="${comment.id}">Show comment</button>
      </div>
    </div>
  `;
  }
  return `
    <div class="comment">
      <div class="comment-meta">
        <a href="${explorerForAddress(chain, comment.author)}" target="_blank" rel="noreferrer">
          ${authorName}
        </a>
        <span>• ${toDateTime(comment.createdAt)}</span>
        <span class="score">Score :: ${comment.score}</span>
      </div>
      <div class="comment-content">${comment.content}</div>
      <div class="actions">
        <button data-action="vote-comment" data-direction="1" data-comment-id="${comment.id}">▲</button>
        <button data-action="vote-comment" data-direction="-1" data-comment-id="${comment.id}">▼</button>
      </div>
    </div>
  `;
}

function renderCompose(chain: ChainConfig) {
  const hasLocalKey = Boolean(state.localKeyPair);
  const hasOnChainKey = Boolean(state.onChainKey);
  const keyStatus = hasLocalKey
    ? hasOnChainKey
      ? "Encryption key ready."
      : "Publish your public key to enable private posts."
    : "Generate or import an encryption key to enable private posts.";

  return `
    <section class="panel">
      <h2>New post</h2>
      <p class="muted">${keyStatus}</p>
      <form data-form="create-post">
        <label>
          Message
          <textarea name="content" rows="4" placeholder="Share your update..."></textarea>
        </label>
        <div class="field">
          <label for="to-input">To (address)</label>
          <div class="to-row">
            <input id="to-input" type="text" name="to" placeholder="0x..." />
            <div class="checkbox inline">
              <input type="checkbox" name="isPrivate" />
              <span>Private message</span>
            </div>
          </div>
        </div>
        <button type="submit" ${state.submittingPost ? "disabled" : ""}>
          ${state.submittingPost ? "Submitting..." : "Publish"}
        </button>
      </form>
    </section>
  `;
}

function renderProfile(chain: ChainConfig) {
  const localKey = state.localKeyPair;
  const onChainKey = state.onChainKey;
  const publicKey = localKey ? serializePublicKey(localKey.publicJwk) : "";
  const publishKey = publicKey || onChainKey || "";
  const onChainStatus = onChainKey
    ? `<div class="key-status good"><input type="checkbox" checked disabled /><span>On-chain key :: SET</span></div>`
    : `<div class="key-status muted">On-chain key :: NOT SET</div>`;

  return `
    <section class="panel">
      <h2>Encryption keys</h2>
      <p class="muted">
        Townsquare generates an ECDH keypair in your browser. The private key never leaves this device.
        The publish field below auto-fills with your local public key.
      </p>
      ${onChainStatus}
      <div class="key-actions">
        <button data-action="generate-key">Generate keypair</button>
      </div>
      <label>
        Local public key
        <textarea rows="4" readonly>${publicKey}</textarea>
      </label>
      <label>
        Public key to publish
        <textarea rows="4" data-role="public-key-input">${publishKey}</textarea>
      </label>
      <div class="key-actions">
        <button data-action="publish-key">Publish to chain</button>
      </div>
    </section>
  `;
}

function renderHelp() {
  return `
    <section class="panel">
      <h2>About</h2>
      <p class="muted">
        This is a demo project for building unstoppable applications. It ships a client-only build,
        on-chain data, and decentralized deployment workflows so you can ship anywhere and keep it live.
      </p>
      <p class="muted">
        You can fork it, swap the contract, and redeploy on the chain of your choice. Learn more at
        <a href="https://bruno.eth.link" target="_blank" rel="noreferrer">bruno.eth.link</a>.
      </p>
    </section>
  `;
}

function renderTabs(chain: ChainConfig) {
  const isDirectPost = (post: Post) => post.to.toLowerCase() !== ZERO_ADDRESS.toLowerCase();
  const account = state.account;
  const inboxPosts = account
    ? state.posts.filter((post) => isDirectPost(post) && post.to.toLowerCase() === account.toLowerCase())
    : [];
  const feedPosts = state.posts.filter((post) => !isDirectPost(post) && !post.isPrivate);
  const inboxCount = inboxPosts.length;
  const posts = state.tab === "inbox" ? inboxPosts : feedPosts;
  const toastHtml = [
    state.status
      ? `<div class="toast success"><span>${state.status}</span><button data-action="dismiss-toast" data-toast="status">Dismiss</button></div>`
      : "",
    state.error
      ? `<div class="toast error"><span>${state.error}</span><button data-action="dismiss-toast" data-toast="error">Dismiss</button></div>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  const content =
    state.tab === "compose"
      ? renderCompose(chain)
      : state.tab === "profile"
        ? renderProfile(chain)
        : state.tab === "help"
          ? renderHelp()
          : renderPosts(chain, posts);

  const inboxDisabled = !state.account;

  return `
    <nav class="tabs">
      <button data-action="switch-tab" data-tab="feed" class="${state.tab === "feed" ? "active" : ""}">
        Feed
      </button>
      <button data-action="switch-tab" data-tab="inbox" class="${state.tab === "inbox" ? "active" : ""}" ${
        inboxDisabled ? "disabled" : ""
      }>
        Inbox (${inboxCount})
      </button>
      <button data-action="switch-tab" data-tab="compose" class="${state.tab === "compose" ? "active" : ""}">
        Post
      </button>
      <button data-action="switch-tab" data-tab="profile" class="${state.tab === "profile" ? "active" : ""}">
        Keys
      </button>
      <button data-action="switch-tab" data-tab="help" class="${state.tab === "help" ? "active" : ""}">
        ?
      </button>
    </nav>
    ${toastHtml}
    <div class="tab-content">${content}</div>
  `;
}

function ensureFallbackProvider() {
  if (state.walletProviders.length) return;
  const injected = window.ethereum as unknown as Eip1193Provider | undefined;
  if (injected) {
    state.walletProviders.push({
      info: { uuid: "injected", name: "Injected", rdns: "injected" },
      provider: injected,
    });
  }
}

function openWalletModal() {
  state.walletModalOpen = true;
  ensureFallbackProvider();
  render();
}

function closeWalletModal() {
  state.walletModalOpen = false;
  render();
}

function renderWalletModal() {
  if (!state.walletModalOpen) return "";
  const providers = state.walletProviders;
  const list =
    providers.length > 0
      ? providers
          .map((item) => {
            const active = state.walletProviderInfo?.uuid === item.info.uuid;
            return `
              <button class="wallet-item" data-action="select-wallet" data-uuid="${item.info.uuid}">
                ${item.info.name}${active ? " (active)" : ""}
              </button>
            `;
          })
          .join("")
      : `<div class="panel">No wallets detected.</div>`;

  return `
    <div class="modal-backdrop" data-action="close-wallet-modal">
      <div class="modal" data-role="wallet-modal">
        <h2>Wallets</h2>
        <div class="wallet-list">${list}</div>
        <div class="wallet-actions">
          ${state.account ? `<button data-action="disconnect-wallet">Disconnect</button>` : ""}
          <button data-action="close-wallet-modal">Close</button>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const chain = chainById(state.chainId);
  const providerLabel = state.walletProviderInfo?.name || "Wallet";
  const accountLabel = state.account ? `${providerLabel} • ${displayName(state.account)}` : "Connect wallet";
  const contractAddress = getContractAddress(chain.id);
  const chainWarning =
    state.account && state.walletChainId && state.walletChainId !== chain.id
      ? `<div class="banner warn">
          Wallet is on chain ${state.walletChainId}. Switch to ${chain.name}.
          <button data-action="switch-chain" data-chain-id="${chain.id}">Switch to ${chain.name}</button>
        </div>`
      : "";

  appRoot.innerHTML = `
    <div class="app">
      <header class="topbar">
        <div>
          <span class="badge">Townsquare</span>
          <span class="subtle">Protocol feed :: Voltaire</span>
        </div>
        <div class="controls">
          <label>
            Chain
            <select data-action="select-chain">
              ${config.chains
                .map(
                  (chainItem) =>
                    `<option value="${chainItem.id}" ${
                      chainItem.id === chain.id ? "selected" : ""
                    }>${chainItem.name}</option>`,
                )
                .join("")}
            </select>
          </label>
          <button data-action="open-wallet-modal">${accountLabel}</button>
        </div>
      </header>
      ${chainWarning}
      ${contractAddress ? "" : `<div class="banner">No Townsquare contract address configured.</div>`}
      ${renderTabs(chain)}
      <footer class="footer">
        <span>Status :: Bun + Effect + Voltaire online</span>
      </footer>
    </div>
    ${renderWalletModal()}
  `;
}

appRoot.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const action = target?.dataset?.action;
  if (!action) return;

  if (action === "open-wallet-modal") {
    openWalletModal();
    return;
  }

  if (action === "close-wallet-modal") {
    closeWalletModal();
    return;
  }

  if (action === "select-wallet") {
    const uuid = target.dataset.uuid;
    if (!uuid) return;
    const selected = state.walletProviders.find((p) => p.info.uuid === uuid);
    if (selected) {
      void connectWallet(selected.provider, selected.info);
    }
    return;
  }

  if (action === "disconnect-wallet") {
    disconnectWalletLocal();
    closeWalletModal();
    return;
  }

  if (action === "switch-tab") {
    const tab = target.dataset.tab as TabId | undefined;
    if (!tab) return;
    if (tab === "inbox" && !state.account) return;
    state.tab = tab;
    render();
    return;
  }

  if (action === "switch-chain") {
    const chainId = Number(target.dataset.chainId);
    if (!Number.isFinite(chainId)) return;
    void ensureWalletOnChain(chainById(chainId));
    return;
  }

  if (action === "dismiss-toast") {
    const kind = target.dataset.toast;
    if (kind === "status") state.status = "";
    if (kind === "error") state.error = "";
    render();
    return;
  }

  if (action === "show-comment") {
    const commentId = Number(target.dataset.commentId);
    if (!commentId) return;
    state.revealedComments.add(commentId);
    render();
    return;
  }

  if (action === "toggle-comments") {
    const postId = Number(target.dataset.postId);
    if (Number.isNaN(postId)) return;
    if (state.expandedComments.has(postId)) {
      state.expandedComments.delete(postId);
      render();
      return;
    }
    state.expandedComments.add(postId);
    void fetchComments(postId);
    return;
  }

  if (action === "vote-post") {
    const postId = Number(target.dataset.postId);
    const direction = Number(target.dataset.direction) as 1 | -1;
    if (!postId || (direction !== 1 && direction !== -1)) return;
    void votePost(postId, direction);
    return;
  }

  if (action === "vote-comment") {
    const commentId = Number(target.dataset.commentId);
    const direction = Number(target.dataset.direction) as 1 | -1;
    if (!commentId || (direction !== 1 && direction !== -1)) return;
    void voteComment(commentId, direction);
    return;
  }

  if (action === "generate-key") {
    void (async () => {
      try {
        const pair = await generateKeyPair();
        saveLocalKeyPair(pair, state.account ?? undefined);
        state.localKeyPair = pair;
        render();
      } catch (err: any) {
        setError(err?.message || "Failed to generate keypair.");
      }
    })();
    return;
  }

  if (action === "publish-key") {
    const input = appRoot.querySelector("textarea[data-role='public-key-input']") as HTMLTextAreaElement | null;
    const value = input?.value.trim() || "";
    if (!value) {
      setError("Public key is required.");
      return;
    }
    void publishEncryptionKey(value);
    return;
  }

  if (action === "load-more") {
    if (!state.loadingPosts) {
      state.page += 1;
      void fetchPosts();
    }
    return;
  }
});

appRoot.addEventListener("change", (event) => {
  const target = event.target as HTMLSelectElement;
  if (target?.dataset?.action !== "select-chain") return;
  const chainId = Number(target.value);
  if (!Number.isFinite(chainId)) return;
  state.chainId = chainId;
  state.page = 0;
  state.comments.clear();
  state.expandedComments.clear();
  state.decryptedCache.clear();
  state.publicKeyCache.clear();
  state.publicKeyPending.clear();
  state.onChainKey = null;
  void fetchOnChainKey();
  void fetchPosts();
  if (state.account) {
    void ensureWalletOnChain(chainById(state.chainId));
  }
  render();
});

appRoot.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const formType = form?.dataset?.form;
  if (formType === "create-post") {
    void createPostFromForm(form);
  }
  if (formType === "comment") {
    const postId = Number(form.dataset.postId);
    if (!postId) return;
    void createCommentFromForm(form, postId);
  }
});

void (async () => {
  render();
  window.addEventListener("eip6963:announceProvider", (event) => {
    registerWalletProvider(event.detail);
  });
  requestWalletProviders();
  ensureFallbackProvider();

  const storedUuid = localStorage.getItem(WALLET_UUID_KEY);
  const storedProvider = storedUuid
    ? state.walletProviders.find((p) => p.info.uuid === storedUuid)
    : null;
  if (storedProvider) {
    setActiveProvider(storedProvider.provider, storedProvider.info);
    attachWalletEvents(storedProvider.provider);
    await trySilentRehydrate(storedProvider.provider);
  } else if (window.ethereum) {
    const injected = window.ethereum as unknown as Eip1193Provider;
    setActiveProvider(injected);
    attachWalletEvents(injected);
    await trySilentRehydrate(injected);
  }
  await fetchPosts();
})();
