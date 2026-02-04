export {};

declare global {
  type Eip1193Provider = {
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  };

  type Eip6963ProviderInfo = {
    uuid: string;
    name: string;
    icon?: string;
    rdns?: string;
  };

  type Eip6963ProviderDetail = {
    info: Eip6963ProviderInfo;
    provider: Eip1193Provider;
  };

  interface Window {
    ethereum?: Eip1193Provider;
  }

  interface WindowEventMap {
    "eip6963:announceProvider": CustomEvent<Eip6963ProviderDetail>;
  }
}
