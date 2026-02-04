const LEGACY_STORAGE_KEY = "townsquare-keypair";
const STORAGE_PREFIX = "townsquare-keypair:";

export type StoredKeyPair = {
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
  createdAt: string;
};

export type EncryptedPayload = {
  v: 1;
  alg: "ECDH-P256+A256GCM";
  iv: string;
  ct: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function ensureSubtle() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error("WebCrypto is not available in this browser.");
  }
}

function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(input: string) {
  const binary = atob(input);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function storageKey(address?: string) {
  const suffix = address ? address.toLowerCase() : "local";
  return `${STORAGE_PREFIX}${suffix}`;
}

function parseStored(raw: string | null): StoredKeyPair | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredKeyPair;
    if (!parsed?.publicJwk || !parsed?.privateJwk) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function loadLocalKeyPair(address?: string): StoredKeyPair | null {
  const primary = parseStored(localStorage.getItem(storageKey(address)));
  if (primary) return primary;
  const legacy = parseStored(localStorage.getItem(LEGACY_STORAGE_KEY));
  if (legacy) {
    localStorage.setItem(storageKey(address), JSON.stringify(legacy));
    return legacy;
  }
  return null;
}

export function saveLocalKeyPair(pair: StoredKeyPair, address?: string) {
  localStorage.setItem(storageKey(address), JSON.stringify(pair));
}

export async function generateKeyPair(): Promise<StoredKeyPair> {
  ensureSubtle();
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey", "deriveBits"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
  return {
    publicJwk,
    privateJwk,
    createdAt: new Date().toISOString(),
  };
}

export function serializePublicKey(publicJwk: JsonWebKey) {
  return JSON.stringify(publicJwk);
}

export function parsePublicKey(raw: string): JsonWebKey | null {
  try {
    const parsed = JSON.parse(raw) as JsonWebKey;
    if (!parsed?.kty) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isEncryptedPayload(raw: string): raw is string {
  try {
    const parsed = JSON.parse(raw) as Partial<EncryptedPayload>;
    return parsed?.alg === "ECDH-P256+A256GCM" && parsed?.v === 1;
  } catch {
    return false;
  }
}

export async function encryptMessage(
  message: string,
  sender: StoredKeyPair,
  recipientPublicJwk: JsonWebKey,
): Promise<string> {
  ensureSubtle();

  const senderPrivateKey = await crypto.subtle.importKey(
    "jwk",
    sender.privateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey"],
  );
  const recipientPublicKey = await crypto.subtle.importKey(
    "jwk",
    recipientPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const aesKey = await crypto.subtle.deriveKey(
    { name: "ECDH", public: recipientPublicKey },
    senderPrivateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoder.encode(message),
  );

  const payload: EncryptedPayload = {
    v: 1,
    alg: "ECDH-P256+A256GCM",
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ciphertext)),
  };

  return JSON.stringify(payload);
}

export async function decryptMessage(
  payloadRaw: string,
  receiver: StoredKeyPair,
  senderPublicJwk: JsonWebKey,
): Promise<string> {
  ensureSubtle();

  const payload = JSON.parse(payloadRaw) as EncryptedPayload;
  if (payload.alg !== "ECDH-P256+A256GCM" || payload.v !== 1) {
    throw new Error("Unsupported encryption payload.");
  }

  const receiverPrivateKey = await crypto.subtle.importKey(
    "jwk",
    receiver.privateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey"],
  );
  const senderPublicKey = await crypto.subtle.importKey(
    "jwk",
    senderPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const aesKey = await crypto.subtle.deriveKey(
    { name: "ECDH", public: senderPublicKey },
    receiverPrivateKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );

  const iv = fromBase64(payload.iv);
  const ciphertext = fromBase64(payload.ct);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    aesKey,
    ciphertext,
  );

  return decoder.decode(decrypted);
}
