export type NativeCurrency = {
  name: string;
  symbol: string;
  decimals: number;
};

export type ChainConfig = {
  id: number;
  name: string;
  rpcUrl: string;
  explorerUrl: string;
  nativeCurrency: NativeCurrency;
};

export type AppConfig = {
  chains: ChainConfig[];
  defaultChainId: number;
  townsquareAddresses: Record<string, string>;
  ens: {
    rpcUrl: string;
    chainId: number;
  };
};

declare global {
  interface Window {
    __APP_CONFIG__?: AppConfig;
  }
}

export function getAppConfig(): AppConfig {
  if (!window.__APP_CONFIG__) {
    throw new Error("Missing __APP_CONFIG__ bootstrap data.");
  }
  return window.__APP_CONFIG__;
}
