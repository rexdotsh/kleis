import { accountById, isKeyActive, state } from "./app-core.js";
import {
  accountIssues,
  providerName,
  providerStatusMap,
} from "./app-render-shared.js";

// Keys can load before the accounts they route to.
const areRoutesPending = () =>
  !(state.accountsLoaded || state.providerStatuses.length);

// Mirrors findRoutingCandidates and selectRoutedAccount on the server: a key's
// pins for a provider win over its primary account, even while disabled.
function keyRoutes(key) {
  const pins = (key.accountScopes || [])
    .map(accountById)
    .filter(Boolean)
    .sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) || b.createdAt - a.createdAt
    );
  return Object.keys(key.reachableModels).map((provider) => {
    const pinned = pins.filter((account) => account.provider === provider);
    const account = pinned.length
      ? (pinned.find((pin) => pin.enabled !== false) ?? pinned[0])
      : state.accounts.find(
          (candidate) => candidate.provider === provider && candidate.isPrimary
        );
    return {
      key,
      provider,
      account: account ?? null,
      pinned: pinned.length > 0,
    };
  });
}

// The worst thing a request on this route runs into now, or null.
function routeIssue({ key, provider, account }) {
  const failing = (text) => ({ severity: "err", text, when: "" });
  if (providerStatusMap().get(provider)?.enabled === false)
    return failing(`${providerName(provider)} is off`);
  if (!account) return failing("no account");
  if (account.enabled === false) return failing("account disabled");
  return (
    accountIssues(account).find((issue) =>
      issueAffects(issue, key, provider)
    ) ?? null
  );
}

const keysUsing = (accountId) =>
  state.keys.filter(
    (key) =>
      isKeyActive(key) &&
      keyRoutes(key).some((route) => route.account?.id === accountId)
  );

// A limit on some models only affects keys that may request one of them from the
// account's provider. The scope comes from the server (LimitScope), where
// "claude-opus" also covers every ID that extends it, such as "claude-opus-4-7".
function issueAffects({ scope }, key, provider) {
  if (!scope || scope.kind === "all") return true;
  if (scope.kind === "unknown") return false;
  const models = key.reachableModels[provider];
  if (!models) return true;
  return models.some((model) =>
    scope.models.some((id) => `${model}-`.startsWith(`${id}-`))
  );
}

export { areRoutesPending, issueAffects, keyRoutes, keysUsing, routeIssue };
