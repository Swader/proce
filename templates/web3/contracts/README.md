## Townsquare contract

This folder includes the on-chain contract for the Townsquare template.

### Deploy with Foundry (recommended)

```bash
forge create \
  --rpc-url https://your-rpc.example \
  --private-key 0xYOUR_PRIVATE_KEY \
  contracts/Townsquare.sol:Townsquare
```

Copy the deployed address into `TOWNSQUARE_ADDRESSES_JSON` in `.env`.

### Notes

- The contract stores posts, comments, votes, and encryption public keys on-chain.
- Private posts are encrypted client-side and still stored publicly on-chain.
