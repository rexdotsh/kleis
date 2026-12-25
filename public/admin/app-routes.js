import { accountById, isKeyActive, state } from "./app-core.js";

// Mirrors findRoutingCandidates and selectRoutedAccount on the server: a key's
// pins for a provider win over its primary account, even while disabled.
function keyRoutes(key) {
  const pins = (key.accountScopes || []).map(accountById).filter(Boolean);
  return key.reachableProviders.map((provider) => {
    const pinned = pins.filter((account) => account.provider === provider);
    const account = pinned.length
      ? (pinned.find((pin) => pin.enabled !== false) ?? pinned[0])
      : state.accounts.find(
          (candidate) => candidate.provider === provider && candidate.isPrimary
        );
    return { provider, account: account ?? null, pinned: pinned.length > 0 };
  });
}

const keysUsing = (accountId) =>
  state.keys.filter(
    (key) =>
      isKeyActive(key) &&
      keyRoutes(key).some((route) => route.account?.id === accountId)
  );

// A limit on some models only affects keys that may use one of them. The scope
// comes from the server (LimitScope), where "claude-opus" also covers every ID
// that extends it, such as "claude-opus-4-7".
function issueAffects({ scope }, key) {
  if (!scope || scope.kind === "all") return true;
  if (scope.kind === "unknown") return false;
  if (!key.modelScopes?.length) return true;
  return key.modelScopes.some((modelScope) => {
    const model = modelScope.split("/").pop();
    return scope.models.some((id) => `${model}-`.startsWith(`${id}-`));
  });
}

export { issueAffects, keyRoutes, keysUsing };
