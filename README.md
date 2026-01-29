# Progressive Centralization Starter Kit

A Bun-first, client-only starter kit for shipping a single-file frontend that can live on
Filebase/IPFS, ENS, and Arweave (with optional ArNS). Everything is configured through `.env`.

## What you get

- Bun-based build pipeline that outputs a portable `dist/index.html`.
- One-command deploy flow: Filebase IPFS pin -> optional Arweave upload -> optional ArNS update -> ENS contenthash update.
- `.env`-driven configuration and a security-first `.gitignore`.
- Two templates: `templates/page` (static) and `templates/web3` (Townsquare).
- Townsquare web3 template with on-chain posts, comments, votes, and encryption keys.
- Cursor + Claude Skills so LLMs can apply the workflow automatically.

## Requirements

- Bun (no Node, no npm)
- Foundry (optional, for deploying Townsquare)

## Create a new project

```bash
bun run init -- --template page --dest ./my-page
bun run init -- --template web3 --dest ./my-web3
```

Use `--force` if the destination already has files.

Then inside your new project:

```bash
bun install
cp .env.example .env
```

## Quick start (from repo root)

```bash
bun install
cp .env.example .env
```

Fill in `.env`, then:

```bash
bun run build
bun run deploy
```

Preview locally:

```bash
bun run preview
```

## Townsquare template

This starter ships a Voltaire + Effect powered web3 template called **Townsquare**.
It includes a Solidity contract and a client that can:

- Publish public posts, comment on posts, and vote on both.
- Publish a public encryption key on-chain.
- Send encrypted private messages (only visible in the inbox of the connected recipient).
- Resolve ENS names on mainnet for display (clickable to your chosen explorer).
- Private posts require the sender and recipient to have published encryption keys.

### Townsquare contract

See `contracts/Townsquare.sol` and `contracts/README.md` for deployment steps.

### App configuration (required for Townsquare)

Set these in `.env`:

- `APP_CHAINS_JSON`: chain list + RPCs + explorers.
- `APP_DEFAULT_CHAIN_ID`: default chain id.
- `TOWNSQUARE_ADDRESSES_JSON`: deployed contract address per chain.
- `ENS_RPC_URL`: mainnet RPC for ENS reverse lookup.

Example:

```bash
APP_DEFAULT_CHAIN_ID=1
APP_CHAINS_JSON='[{"id":1,"name":"Ethereum","rpcUrl":"https://eth.llamarpc.com","explorerUrl":"https://etherscan.io","nativeCurrency":{"name":"Ether","symbol":"ETH","decimals":18}}]'
TOWNSQUARE_ADDRESSES_JSON='{"1":"0xYOUR_CONTRACT"}'
ENS_RPC_URL="https://eth.llamarpc.com"
```

### Encryption keys

- Generate a keypair in the UI (`Keys` tab) and publish the public key on-chain.
- Private messages are encrypted in the browser; your private key stays in local storage.
- Encrypted payloads are still stored on-chain; privacy depends on encryption.

## Configuration

Everything is optional until you call `bun run deploy`. Required values depend on what you
choose to deploy.

### App metadata (optional)

- `APP_NAME`: Display name used by build + deploy logs.
- `APP_TAG`: Used for Arweave/ArNS `App-Name` tags.
- `APP_DESCRIPTION`: Injected into HTML metadata.

### Build sizing (optional)

- `INLINE_JS_MAX_BYTES`: inline JS if bundle is below this size (default `500000`).
- `FORCE_EXTERNAL_JS=1`: always emit `dist/app.js` instead of inlining.
- The deploy script only uploads `dist/index.html`; keep a single-file build when using `bun run deploy`.
- For external JS builds, host the full `dist/` directory via static hosting or IPFS folders.

### Filebase IPFS (required unless using `--cid` / `IPFS_CID`)

- `FILEBASE_BUCKET`
- `FILEBASE_BUCKET_KEY` (defaults to `ENS_NAME` or `APP_TAG` if omitted)
- `FILEBASE_ROOT_KEY`
- `FILEBASE_ROOT_SECRET`
- `FILEBASE_ENDPOINT` (default `https://s3.filebase.com`)

### ENS / Ethereum (required unless `SKIP_ENS=1` or `--skip-ens`)

- `ENS_NAME`
- `PRIVATE_KEY`
- `ETH_RPC_URL`

Optional flags:

- `DRY_RUN=1` (build + upload only, skip ENS)
- `SKIP_ENS=1` (same as `--skip-ens`)
- `NO_RESOLVER_SWITCH=1` (don't auto-switch to the canonical PublicResolver)
- `ANVIL_FUND_DEPLOYER=1` (auto-fund the deployer on a local Anvil mainnet fork)
- `IPFS_CID` (use an existing CID instead of Filebase upload)

### Arweave + ArNS (optional)

- `ARWEAVE_KEY` (raw JSON string) or `ARWEAVE_KEYFILE` / `ARWEAVE_WALLET` (path to JSON)
- `ARWEAVE_GATEWAY` (default `https://arweave.net`)
- `ARNS_NAME` or `ARNS_PROCESS_ID`
- `ARNS_UNDERNAME` (defaults to base name)
- `ARNS_TTL_SECONDS` (default `3600`)
- `ARNS_NETWORK` (`mainnet` or `testnet`)
- `ARNS_GATEWAY_DOMAIN` (default `arweave.net`)

## Deploy flags

```bash
bun run deploy -- --dry-run
bun run deploy -- --skip-ens
bun run deploy -- --cid bafy...
bun run deploy -- --name yourname.eth
bun run deploy -- --no-resolver-switch
```

## Customize the UI

- `src/main.ts`: main UI logic
- `src/styles.css`: styles
- `src/template.html`: document shell + metadata placeholders
- `public/`: optional static assets (will be copied to `dist/`)

## Project layout

```
.
├── contracts/
├── templates/
├── src/
│   ├── build.ts
│   ├── config.ts
│   ├── crypto.ts
│   ├── deploy.ts
│   ├── main.ts
│   ├── preview.ts
│   ├── styles.css
│   ├── townsquareAbi.ts
│   ├── template.html
│   └── types.d.ts
├── public/
├── dist/
├── .env.example
└── .gitignore
```

## Skills (Cursor + Claude)

This repo ships a project skill in:

- `.cursor/skills/progressive-centralization-starter/`
- `.claude/skills/progressive-centralization-starter/`

Use it when you want an LLM to bootstrap or deploy a new progressive centralization frontend.

## Security notes

- Keep `.env` out of version control (already covered by `.gitignore`).
- Prefer `ARWEAVE_KEYFILE` over inlining JSON in `.env`.
- Encryption private keys are stored in the browser's local storage; treat them as sensitive.

## References

- https://platform.claude.com/docs/en/agents-and-tools/agent-skills/quickstart
- https://cursor.com/docs/context/skills
