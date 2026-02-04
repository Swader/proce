# Progressive Centralization Page Starter

A Bun-first static page starter that builds a portable `dist/index.html` for IPFS/ENS/Arweave hosting.

## Quick start

```bash
bun install
cp .env.example .env
bun run build
```

Preview locally:

```bash
bun run preview
```

In the root starter repo, use `bun run build page` and `bun run preview page` to target this template.

## Deploy

```bash
bun run deploy
```

Optional flags:

- `--dry-run`: build + upload only, skip ENS
- `--skip-ens`: skip ENS update
- `--cid <cid>`: use an existing IPFS CID
- `--name <ens>`: override ENS name

## Configuration

Edit `.env` for Filebase, ENS, Arweave, and build sizing options.

## Notes

- The deploy script uploads `dist/index.html` only. Keep single-file builds when deploying via Filebase/ENS.
