import { Effect } from "effect";
import { Address } from "@tevm/voltaire";
import {
  BrowserTransport,
  Contract,
  HttpProviderFetch,
  JsonRpcAccount,
  Provider,
  Signer,
  TransportService,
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

type TabId = "feed" | "inbox" | "compose" | "profile";

const app = document.querySelector<HTMLDivElement>("#app");

if (!app) {
  throw new Error("Missing #app container.");
}

const config = getAppConfig();

const state = {
  chainId: config.defaultChainId,
  tab: "feed" as TabId,
  account: null as `0x${string}` | null,
  walletChainId: null as number | null,
  posts: [] as Post[],
  comments: new Map<number, Comment[]>(),
  expandedComments: new Set<number>(),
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
};

const formatAddress = (addr: string) =>
  addr.length > 10 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;

const toDateTime = (timestamp: number) => {
  if (!timestamp) return "unknown";
  const date = new Date(timestamp * 1000);
  return date.toLocaleString();
};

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

const runWithTransport = async <T,>(program: AnyEffect<T>) =>
  Effect.runPromise(program.pipe(Effect.provide(BrowserTransport)));

const readFromChain = async <T,>(chain: ChainConfig, program: AnyEffect<T>) =>
  Effect.runPromise(program.pipe(Effect.provide(HttpProviderFetch(chain.rpcUrl))));

const readFromRpc = async <T,>(rpcUrl: string, program: AnyEffect<T>) =>
  Effect.runPromise(program.pipe(Effect.provide(HttpProviderFetch(rpcUrl))));

const readTownsquare = async <T,>(chain: ChainConfig, functionName: string, args: readonly unknown[] = []) => {
  const address = getContractAddress(chain.id);
  if (!address) {
    throw new Error("Townsquare contract not configured for this chain.");
  }
  const program = readContract({
    address,
    abi: TOWNSQUARE_ABI,
    functionName,
    args,
  }) as unknown as AnyEffect<T>;
  return readFromChain(chain, program);
};

const withWalletSigner = async <T,>(account: `0x${string}`, program: AnyEffect<T>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(Signer.Live),
      Effect.provide(JsonRpcAccount(Address.fromHex(account))),
      Effect.provide(Provider),
      Effect.provide(BrowserTransport),
    ),
  );

async function requestWalletAccess() {
  const program = Effect.gen(function* () {
    const transport = yield* TransportService;
    const accounts = yield* transport.request<string[]>("eth_requestAccounts");
    const chainIdHex = yield* transport.request<string>("eth_chainId");
    return {
      accounts,
      chainId: Number.parseInt(chainIdHex, 16),
    };
  });
  return runWithTransport(program);
}

async function getWalletState() {
  if (!window.ethereum) return null;
  const program = Effect.gen(function* () {
    const transport = yield* TransportService;
    const accounts = yield* transport.request<string[]>("eth_accounts");
    const chainIdHex = yield* transport.request<string>("eth_chainId");
    return {
      accounts,
      chainId: Number.parseInt(chainIdHex, 16),
    };
  });
  return runWithTransport(program);
}

async function switchWalletChain(chain: ChainConfig) {
  const chainIdHex = `0x${chain.id.toString(16)}`;
  const program = Effect.gen(function* () {
    const transport = yield* TransportService;
    yield* transport.request<void>("wallet_switchEthereumChain", [{ chainId: chainIdHex }]);
  });
  try {
    await runWithTransport(program);
  } catch (err: any) {
    if (err?.code === 4902) {
      const addProgram = Effect.gen(function* () {
        const transport = yield* TransportService;
        yield* transport.request<void>("wallet_addEthereumChain", [
          {
            chainId: chainIdHex,
            chainName: chain.name,
            nativeCurrency: chain.nativeCurrency,
            rpcUrls: [chain.rpcUrl],
            blockExplorerUrls: [chain.explorerUrl],
          },
        ]);
      });
      await runWithTransport(addProgram);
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

async function connectWallet() {
  clearFlash();
  try {
    const { accounts, chainId } = await requestWalletAccess();
    state.account = (accounts[0] || null) as `0x${string}` | null;
    state.walletChainId = chainId ?? null;
    await fetchOnChainKey();
    render();
  } catch (err: any) {
    setError(err?.message || "Wallet connection failed.");
  }
}

async function createPostFromForm(form: HTMLFormElement) {
  clearFlash();
  const content = (form.querySelector("textarea[name='content']") as HTMLTextAreaElement)?.value.trim();
  const isPrivate = (form.querySelector("input[name='isPrivate']") as HTMLInputElement)?.checked ?? false;
  const toRaw = (form.querySelector("input[name='to']") as HTMLInputElement)?.value.trim() || "0x0000000000000000000000000000000000000000";

  if (!state.account) {
    setError("Connect a wallet to post.");
    return;
  }
  if (!content) {
    setError("Message content is required.");
    return;
  }
  if (isPrivate) {
    if (toRaw === "0x0000000000000000000000000000000000000000") {
      setError("Recipient address is required for private posts.");
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(toRaw)) {
      setError("Recipient address must be a valid 0x address.");
      return;
    }
  }

  const chain = chainById(state.chainId);
  const address = getContractAddress(chain.id);
  if (!address) {
    setError("No Townsquare contract address configured for this chain.");
    return;
  }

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

  const program = Effect.gen(function* () {
    const contract = yield* Contract(address, TOWNSQUARE_ABI);
    return yield* contract.write.createPost(payload, isPrivate, toRaw as `0x${string}`);
  });

  try {
    await ensureWalletOnChain(chain);
    const hash = await withWalletSigner(state.account, program);
    setStatus(`Post submitted: ${explorerForTx(chain, String(hash))}`);
    form.reset();
    await fetchPosts();
  } catch (err: any) {
    setError(err?.message || "Failed to submit post.");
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

  const program = Effect.gen(function* () {
    const contract = yield* Contract(address, TOWNSQUARE_ABI);
    return yield* contract.write.createComment(BigInt(postId), content);
  });

  try {
    await ensureWalletOnChain(chain);
    await withWalletSigner(state.account, program);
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
  const program = Effect.gen(function* () {
    const contract = yield* Contract(address, TOWNSQUARE_ABI);
    return yield* contract.write.votePost(BigInt(postId), BigInt(direction));
  });
  try {
    await ensureWalletOnChain(chain);
    await withWalletSigner(state.account, program);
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
  const program = Effect.gen(function* () {
    const contract = yield* Contract(address, TOWNSQUARE_ABI);
    return yield* contract.write.voteComment(BigInt(commentId), BigInt(direction));
  });
  try {
    await ensureWalletOnChain(chain);
    await withWalletSigner(state.account, program);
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

  const program = Effect.gen(function* () {
    const contract = yield* Contract(address, TOWNSQUARE_ABI);
    return yield* contract.write.setEncryptionKey(rawKey);
  });

  try {
    await ensureWalletOnChain(chain);
    await withWalletSigner(state.account, program);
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
    return state.ensCache.get(address) || formatAddress(address);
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
            <div class="score">Score ${post.score}</div>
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
  return `
    <div class="comment">
      <div class="comment-meta">
        <a href="${explorerForAddress(chain, comment.author)}" target="_blank" rel="noreferrer">
          ${authorName}
        </a>
        <span>• ${toDateTime(comment.createdAt)}</span>
        <span class="score">Score ${comment.score}</span>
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
        <label class="checkbox">
          <input type="checkbox" name="isPrivate" />
          Private message (encrypted)
        </label>
        <label>
          To (address)
          <input type="text" name="to" placeholder="0x..." />
        </label>
        <button type="submit">Publish</button>
      </form>
    </section>
  `;
}

function renderProfile(chain: ChainConfig) {
  const localKey = state.localKeyPair;
  const onChainKey = state.onChainKey;
  const publicKey = localKey ? serializePublicKey(localKey.publicJwk) : "";

  return `
    <section class="panel">
      <h2>Encryption keys</h2>
      <p class="muted">
        Townsquare uses browser-generated ECDH keys for private messages. Your private key stays in
        local storage. Publish the public key on-chain to receive private messages.
      </p>
      <div class="key-actions">
        <button data-action="generate-key">Generate keypair</button>
      </div>
      <label>
        Local public key
        <textarea rows="4" readonly>${publicKey}</textarea>
      </label>
      <label>
        On-chain public key
        <textarea rows="4" data-role="public-key-input">${onChainKey ?? ""}</textarea>
      </label>
      <div class="key-actions">
        <button data-action="publish-key">Publish to chain</button>
      </div>
    </section>
  `;
}

function renderTabs(chain: ChainConfig) {
  const posts =
    state.tab === "inbox"
      ? state.posts.filter(
          (post) =>
            post.isPrivate && state.account && post.to.toLowerCase() === state.account.toLowerCase(),
        )
      : state.posts.filter((post) => !post.isPrivate);

  const content =
    state.tab === "compose"
      ? renderCompose(chain)
      : state.tab === "profile"
        ? renderProfile(chain)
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
        Inbox
      </button>
      <button data-action="switch-tab" data-tab="compose" class="${state.tab === "compose" ? "active" : ""}">
        Post
      </button>
      <button data-action="switch-tab" data-tab="profile" class="${state.tab === "profile" ? "active" : ""}">
        Keys
      </button>
    </nav>
    <div class="tab-content">${content}</div>
  `;
}

function render() {
  const chain = chainById(state.chainId);
  const accountLabel = state.account ? displayName(state.account) : "Connect wallet";
  const contractAddress = getContractAddress(chain.id);
  const chainWarning =
    state.account && state.walletChainId && state.walletChainId !== chain.id
      ? `<div class="banner warn">Wallet is on chain ${state.walletChainId}. Switch to ${chain.name}.</div>`
      : "";

  app.innerHTML = `
    <div class="app">
      <header class="topbar">
        <div>
          <span class="badge">Townsquare</span>
          <span class="subtle">Voltaire-powered Web3 template</span>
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
          <button data-action="connect-wallet">${accountLabel}</button>
        </div>
      </header>
      ${chainWarning}
      ${contractAddress ? "" : `<div class="banner">No Townsquare contract address configured.</div>`}
      ${state.status ? `<div class="banner success">${state.status}</div>` : ""}
      ${state.error ? `<div class="banner error">${state.error}</div>` : ""}
      ${renderTabs(chain)}
      <footer class="footer">
        <span>Powered by Bun, Effect, and Voltaire.</span>
      </footer>
    </div>
  `;
}

app.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const action = target?.dataset?.action;
  if (!action) return;

  if (action === "connect-wallet") {
    void connectWallet();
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
        saveLocalKeyPair(pair);
        state.localKeyPair = pair;
        render();
      } catch (err: any) {
        setError(err?.message || "Failed to generate keypair.");
      }
    })();
    return;
  }

  if (action === "publish-key") {
    const input = app.querySelector("textarea[data-role='public-key-input']") as HTMLTextAreaElement | null;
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

app.addEventListener("change", (event) => {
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

app.addEventListener("submit", (event) => {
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
  const wallet = await getWalletState();
  if (wallet?.accounts?.length) {
    state.account = wallet.accounts[0] as `0x${string}`;
    state.walletChainId = wallet.chainId ?? null;
    await fetchOnChainKey();
  }
  if (window.ethereum?.on) {
    window.ethereum.on("accountsChanged", (accounts: unknown) => {
      const list = Array.isArray(accounts) ? accounts : [];
      state.account = (list[0] || null) as `0x${string}` | null;
      void fetchOnChainKey();
      render();
    });
    window.ethereum.on("chainChanged", (chainId: unknown) => {
      if (typeof chainId === "string") {
        state.walletChainId = Number.parseInt(chainId, 16);
      }
      render();
    });
  }
  await fetchPosts();
})();
