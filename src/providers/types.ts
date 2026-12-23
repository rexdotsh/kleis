import type { Database } from "../db";
import type { ProviderAccountRecord } from "../db/repositories/provider-accounts";
import type { Provider } from "../db/schema";
import type { ProviderAccountMetadata } from "./metadata";

export type ProviderOAuthStartInput = {
  database: Database;
  options?: Record<string, unknown>;
  now: number;
};

export type ProviderOAuthStartResult = {
  authorizationUrl: string;
  state: string;
  method: "auto" | "code";
  instructions?: string;
};

export type ProviderOAuthCompleteInput = {
  database: Database;
  state: string;
  code?: string;
  // Runs before every device sign-in poll; throwing stops the polling.
  beforePoll?: () => Promise<void>;
  now: number;
};

export type ProviderTokenResult = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  accountId: string | null;
  replaceAccountId?: string;
  metadata: ProviderAccountMetadata | null;
  label?: string | null;
};

export type ProviderAdapter = {
  provider: Provider;
  startOAuth(input: ProviderOAuthStartInput): Promise<ProviderOAuthStartResult>;
  completeOAuth(
    input: ProviderOAuthCompleteInput
  ): Promise<ProviderTokenResult>;
  refreshAccount?(
    account: ProviderAccountRecord,
    now: number
  ): Promise<ProviderTokenResult>;
};
