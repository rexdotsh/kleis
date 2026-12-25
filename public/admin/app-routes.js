import { accountById, isKeyActive, state } from "./app-core.js";
import {
  accountIssues,
  modelSlug,
  providerName,
  providerStatusMap,
} from "./app-render-shared.js";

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
  return key.reachableProviders.map((provider) => {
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
    accountIssues(account).find((issue) => issueAffects(issue, key)) ?? null
  );
}

const keysUsing = (accountId) =>
  state.keys.filter(
    (key) =>
      isKeyActive(key) &&
      keyRoutes(key).some((route) => route.account?.id === accountId)
  );

// A limit on one model only affects keys that may use that model.
const issueAffects = (issue, key) =>
  !(issue.model && key.modelScopes?.length) ||
  key.modelScopes.some((scope) => modelSlug(scope).includes(issue.model));

export { issueAffects, keyRoutes, keysUsing, routeIssue };
