import type { Database } from "../../db";
import {
  createConnectLink,
  createReauthLink,
  findAccountLink,
  findOpenAccountLinkOAuthState,
  holdAccountLink,
  recordAccountLinkFailure,
  releaseAccountLink,
  swapAccountLinkOAuthState,
  type AccountLinkPurpose,
  type AccountLinkRecord,
  type ConnectLinkSummary,
  type ReauthLinkSummary,
} from "../../db/repositories/account-links";
import {
  deleteOAuthState,
  type OAuthStateRecord,
} from "../../db/repositories/oauth-states";
import {
  ProviderAccountIdentityMissingError,
  ProviderAccountReauthorizationConflict,
  type ProviderAccountRecord,
} from "../../db/repositories/provider-accounts";
import type { Provider } from "../../db/schema";
import { ClaudeShortSignInError } from "../../providers/claude";
import { readCodexDeviceCode } from "../../providers/codex";
import { OAuthError } from "../../providers/http";
import { errorLogFields, logWarn } from "../../utils/log";
import { expireProviderAccountTracking } from "./provider-account-tracking";
import {
  completeProviderOAuth,
  ProviderReauthorizationClaimedError,
  startProviderOAuth,
} from "./provider-service";

const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LINK_MAX_FAILED_ATTEMPTS = 10;
const LINK_TOKEN_PATTERN = /^[\w-]{43}$/u;
const LINK_START_ATTEMPTS = 5;
// Outlasts a slow poll and the wait after it. When a server stops, another one
// can take over its polling after this long.
const DEVICE_HOLD_MS = 60_000;

// A link only renews the same Claude user and organization, so the account
// must have both on record.
export const reauthLinkUnsupportedReason = (
  account: ProviderAccountRecord
): string | null => {
  if (account.provider !== "claude") {
    return "Reauthorize links are only available for Claude accounts";
  }
  const { metadata } = account;
  if (
    metadata?.provider !== "claude" ||
    !metadata.accountUuid ||
    !metadata.organizationUuid
  ) {
    return "This account has no stored Claude user and organization, so a link can't check who signs in. Reauthorize it from the admin instead.";
  }
  return null;
};

// What the public page may show: the provider and the label. Claude labels
// default to the account's email, so an existing account's email label is
// hidden.
export type AccountLinkTarget = {
  purpose: AccountLinkPurpose;
  provider: Provider;
  label: string | null;
};

const toTarget = (
  link: AccountLinkRecord,
  account: ProviderAccountRecord | null
): AccountLinkTarget | null => {
  if (account) {
    const label = account.label?.trim() || null;
    return reauthLinkUnsupportedReason(account) === null
      ? {
          purpose: "reauth",
          provider: account.provider,
          label: label && !label.includes("@") ? label : null,
        }
      : null;
  }
  return link.provider
    ? { purpose: "connect", provider: link.provider, label: link.label }
    : null;
};

export type AccountLinkView = AccountLinkTarget & {
  // "working" is a device sign-in getting its code or saving the account.
  status: "start" | "waiting" | "working" | "done";
  device: { verificationUrl: string; userCode: string } | null;
  lastError: string | null;
};

export class AccountLinkError extends Error {
  constructor(
    message: string,
    readonly linkUsable: boolean
  ) {
    super(message);
    this.name = "AccountLinkError";
  }
}

const unavailable = () =>
  new AccountLinkError("This link is no longer valid.", false);

const generateLinkToken = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export const shareReauthLink = async (
  database: Database,
  account: ProviderAccountRecord,
  now: number
): Promise<ReauthLinkSummary & { token: string }> => {
  const token = generateLinkToken();
  const link = await createReauthLink(
    database,
    { providerAccountId: account.id, token, expiresAt: now + LINK_TTL_MS },
    now
  );
  return { ...link, token };
};

export const shareConnectLink = async (
  database: Database,
  input: { provider: Provider; label: string },
  now: number
): Promise<ConnectLinkSummary & { token: string }> => {
  const token = generateLinkToken();
  const link = await createConnectLink(
    database,
    { ...input, token, expiresAt: now + LINK_TTL_MS },
    now
  );
  return { ...link, token };
};

type FoundLink = {
  link: AccountLinkRecord;
  target: AccountLinkTarget;
  signIn: OAuthStateRecord | null;
};

const findLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  now: number
): Promise<FoundLink | null> => {
  if (!LINK_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const found = await findAccountLink(database, purpose, token, now);
  const target = found && toTarget(found.link, found.account);
  return target ? { link: found.link, target, signIn: found.signIn } : null;
};

const findOpenLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  now: number
): Promise<FoundLink> => {
  const found = await findLink(database, purpose, token, now);
  if (!found || found.link.usedAt !== null) {
    throw unavailable();
  }
  return found;
};

const linkedAccount = ({ link, target }: FoundLink) =>
  link.providerAccountId
    ? { id: link.id, accountId: link.providerAccountId }
    : { id: link.id, label: target.label ?? "" };

const failureMessage = (
  { purpose, provider }: AccountLinkTarget,
  error: unknown
): string => {
  if (error instanceof ProviderAccountReauthorizationConflict) {
    return purpose === "reauth"
      ? "You signed in to a different Claude account or organization than the one this link is for. Sign in with the same account and try again."
      : `The ${provider === "claude" ? "Claude" : "ChatGPT"} account you signed in to is already connected. Use a different account, or ask the Kleis admin to renew that one.`;
  }
  if (error instanceof ProviderAccountIdentityMissingError) {
    return provider === "claude"
      ? "Claude didn't say which user and organization signed in, so the account wasn't connected. Get a new sign-in link and try again."
      : "OpenAI didn't say which user and workspace signed in, so the account wasn't connected. Get a new code and try again.";
  }
  if (error instanceof ClaudeShortSignInError) {
    return error.message;
  }
  if (error instanceof OAuthError) {
    const code = error.code ? ` (${error.code})` : "";
    return provider === "claude"
      ? `Claude didn't accept that code${code}. A code works once and expires within minutes. Get a new sign-in link and try again.`
      : `OpenAI didn't complete the sign-in${code}. Get a new code and try again.`;
  }
  return `The sign-in didn't complete. Get a new ${provider === "claude" ? "sign-in link" : "code"} and try again.`;
};

const recordFailure = async (
  database: Database,
  { link, target }: FoundLink,
  error: unknown
): Promise<AccountLinkError> => {
  logWarn("account_link_sign_in_failed", {
    purpose: target.purpose,
    provider: target.provider,
    linkId: link.id,
    providerAccountId: link.providerAccountId,
    ...errorLogFields(error),
  });
  const message = failureMessage(target, error);
  const status = await recordAccountLinkFailure(
    database,
    link.id,
    message,
    LINK_MAX_FAILED_ATTEMPTS,
    Date.now()
  );
  if (status === "unavailable") return unavailable();
  if (status === "attempt_limit") {
    return new AccountLinkError(
      "Too many failed attempts, so this link no longer works. Ask for a new one.",
      false
    );
  }
  return new AccountLinkError(message, true);
};

// Polls a device sign-in until it is approved or expires. It holds the link
// meanwhile, so only one caller across all server processes polls it.
const finishDeviceSignIn = async (
  database: Database,
  found: FoundLink,
  signIn: OAuthStateRecord
): Promise<void> => {
  const { link, target } = found;
  let heldUntil: number | null = null;
  const extendHold = async () => {
    const previous = heldUntil;
    heldUntil = null;
    const now = Date.now();
    const until = now + DEVICE_HOLD_MS;
    if (!(await holdAccountLink(database, link, previous, until, now))) {
      throw new Error("Another caller polls this sign-in or its link closed");
    }
    heldUntil = until;
  };
  try {
    const account = await completeProviderOAuth(
      database,
      target.provider,
      {
        state: signIn.state,
        link: linkedAccount(found),
        beforePoll: extendHold,
      },
      Date.now()
    );
    expireProviderAccountTracking(account.id);
  } catch (error) {
    if (
      heldUntil === null ||
      error instanceof ProviderReauthorizationClaimedError
    ) {
      return;
    }
    if (Date.now() >= signIn.expiresAt) {
      await releaseAccountLink(database, link.id, heldUntil, {
        lastError: "The code expired before it was used. Get a new one.",
      });
      return;
    }
    await deleteOAuthState(database, signIn.state);
    await recordFailure(database, found, error);
  }
};

// Viewing a device sign-in that nobody is polling starts the polling, which
// also picks it up again after a server restart.
export const viewAccountLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  now: number
): Promise<AccountLinkView | null> => {
  const found = await findLink(database, purpose, token, now);
  if (!found) {
    return null;
  }
  const { link, target, signIn } = found;
  const view = { ...target, device: null, lastError: link.lastError };
  if (link.usedAt !== null) {
    return purpose === "connect" ? { ...view, status: "done" } : null;
  }
  const held = link.pollingUntil !== null && link.pollingUntil > now;
  const device =
    signIn?.provider === "codex"
      ? readCodexDeviceCode(signIn.metadataJson)
      : null;
  if (!signIn || !device) {
    return { ...view, status: held ? "working" : "start" };
  }
  if (!held) {
    finishDeviceSignIn(database, found, signIn).catch((error: unknown) => {
      logWarn("account_link_polling_failed", {
        linkId: link.id,
        ...errorLogFields(error),
      });
    });
  }
  return { ...view, status: "waiting", device };
};

// A device code can be used until it expires, so a new one is only requested
// once the link's last sign-in is over.
const startDeviceSignIn = async (
  database: Database,
  { link, target, signIn }: FoundLink,
  now: number
): Promise<void> => {
  const heldUntil = now + DEVICE_HOLD_MS;
  if (
    signIn ||
    !(await holdAccountLink(database, link, null, heldUntil, now))
  ) {
    return;
  }
  let state: string;
  try {
    ({ state } = await startProviderOAuth(
      database,
      target.provider,
      { options: { mode: "headless" } },
      now
    ));
  } catch (error) {
    logWarn("account_link_start_failed", {
      provider: target.provider,
      linkId: link.id,
      ...errorLogFields(error),
    });
    await releaseAccountLink(database, link.id, heldUntil, {
      lastError: "OpenAI didn't give out a code. Try again in a minute.",
    });
    return;
  }
  const saved = await releaseAccountLink(database, link.id, heldUntil, {
    oauthState: state,
    lastError: null,
  });
  if (!saved) {
    await deleteOAuthState(database, state);
  }
};

// Each start replaces the link's previous sign-in flow and deletes it, so a
// link holds at most one, even when starts race.
const startCodeSignIn = async (
  database: Database,
  { link, target }: FoundLink,
  now: number
): Promise<string> => {
  const flow = await startProviderOAuth(
    database,
    target.provider,
    link.providerAccountId
      ? { options: { replaceAccountId: link.providerAccountId } }
      : {},
    now
  );
  let previous = link.oauthState;
  for (let attempt = 0; attempt < LINK_START_ATTEMPTS; attempt++) {
    if (
      await swapAccountLinkOAuthState(
        database,
        link.id,
        previous,
        flow.state,
        now
      )
    ) {
      if (previous) {
        await deleteOAuthState(database, previous);
      }
      return flow.authorizationUrl;
    }
    const current = await findOpenAccountLinkOAuthState(database, link.id, now);
    if (!current) {
      break;
    }
    previous = current.oauthState;
  }
  await deleteOAuthState(database, flow.state);
  if (!(await findOpenAccountLinkOAuthState(database, link.id, now))) {
    throw unavailable();
  }
  throw new AccountLinkError(
    "Another sign-in was started with this link at the same time. Get a new sign-in link.",
    true
  );
};

// A Claude sign-in returns the URL to open; the code it ends with completes
// the link. A Codex sign-in returns null, since its view shows the code to
// enter and Kleis notices the approval by itself.
export const startAccountLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  now: number
): Promise<AccountLinkTarget & { authorizationUrl: string | null }> => {
  const found = await findOpenLink(database, purpose, token, now);
  if (found.target.provider === "codex") {
    await startDeviceSignIn(database, found, now);
    await viewAccountLink(database, purpose, token, Date.now());
    return { ...found.target, authorizationUrl: null };
  }
  return {
    ...found.target,
    authorizationUrl: await startCodeSignIn(database, found, now),
  };
};

export const completeAccountLink = async (
  database: Database,
  purpose: AccountLinkPurpose,
  token: string,
  code: string,
  now: number
): Promise<AccountLinkTarget> => {
  const found = await findOpenLink(database, purpose, token, now);
  const { link, target } = found;
  if (!link.oauthState || target.provider !== "claude") {
    throw new AccountLinkError("Get a sign-in link first.", true);
  }
  try {
    const account = await completeProviderOAuth(
      database,
      target.provider,
      { state: link.oauthState, code, link: linkedAccount(found) },
      now
    );
    expireProviderAccountTracking(account.id);
    return target;
  } catch (error) {
    if (error instanceof ProviderReauthorizationClaimedError) {
      throw unavailable();
    }
    throw await recordFailure(database, found, error);
  }
};
