---
name: progressive-centralization-starter
description: Bootstrap Bun-based single-file frontends with Filebase/IPFS, ENS, and Arweave/ArNS deploy tooling. Use when creating a progressive centralization starter project, setting up .env-driven deploys, or when the user asks to "just do it" for IPFS/ENS/Arweave hosting.
---

# Progressive Centralization Starter

## Scaffold a new project

- `bun run init -- --template page --dest ./my-page`
- `bun run init -- --template web3 --dest ./my-web3`

## Quick start (inside a template project)

1. `bun install`
2. `cp .env.example .env`
3. Fill `.env`
4. `bun run build`
5. `bun run deploy`
6. `bun run preview` (optional)

## Configuration essentials

- Townsquare app: `APP_CHAINS_JSON`, `APP_DEFAULT_CHAIN_ID`, `TOWNSQUARE_ADDRESSES_JSON`
- Filebase IPFS: `FILEBASE_BUCKET`, `FILEBASE_ROOT_KEY`, `FILEBASE_ROOT_SECRET`
- ENS: `ENS_NAME`, `PRIVATE_KEY`, `ETH_RPC_URL`
- Optional Arweave/ArNS: `ARWEAVE_KEY` / `ARWEAVE_KEYFILE`, `ARNS_NAME` or `ARNS_PROCESS_ID`

## Deploy flags

- `--dry-run` (build + upload only)
- `--skip-ens` (skip ENS update)
- `--cid <cid>` (use an existing CID)
- `--name <ens>` (override ENS name)
- `--no-resolver-switch` (avoid auto-switching resolver)

## Customize the frontend

- `src/main.ts`: UI logic
- `src/styles.css`: styles
- `src/template.html`: metadata + placeholders
- `public/`: optional static assets copied into `dist/`
- `contracts/Townsquare.sol`: on-chain template contract

## Guardrails

- Use Bun for all commands; do not use npm or Node.
- Never commit `.env` or wallet keys.
