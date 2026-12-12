import type { ProviderOAuthCompleteInput } from "./types";

const encodeBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export const decodeBase64Url = (value: string): string => {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4;
  const padded =
    padding === 0 ? normalized : normalized + "=".repeat(4 - padding);
  return atob(padded);
};

export const readOAuthCallbackCode = (
  input: ProviderOAuthCompleteInput,
  providerLabel: string
): { code: string; state?: string } => {
  const value = input.code?.trim() ?? "";
  const url = URL.parse(value);
  const [code, state] =
    url?.host || url?.searchParams.has("code")
      ? [url.searchParams.get("code"), url.searchParams.get("state")]
      : value.split("#", 2);
  if (!code?.trim()) {
    throw new Error(
      `${providerLabel} OAuth completion requires an authorization code`
    );
  }
  if (state && state !== input.state) {
    throw new Error(`${providerLabel} OAuth callback state mismatch`);
  }
  return state ? { code, state } : { code };
};

export const generateState = (): string =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export const generatePkce = async (): Promise<{
  verifier: string;
  challenge: string;
}> => {
  const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return {
    verifier,
    challenge: encodeBase64Url(new Uint8Array(digest)),
  };
};
