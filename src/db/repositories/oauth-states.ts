import { and, eq, gt, lte } from "drizzle-orm";

import type { Database } from "../index";
import { oauthStates, type Provider } from "../schema";

export type OAuthStateRecord = typeof oauthStates.$inferSelect;

// Expired states are cleared whenever a new one is created.
export const createOAuthState = async (
  database: Database,
  input: OAuthStateRecord
): Promise<void> => {
  await database.batch([
    database.delete(oauthStates).where(lte(oauthStates.expiresAt, Date.now())),
    database.insert(oauthStates).values(input),
  ]);
};

export const findOAuthState = async (
  database: Database,
  state: string,
  provider: Provider,
  now: number
): Promise<OAuthStateRecord | null> => {
  const row = await database.query.oauthStates.findFirst({
    where: and(
      eq(oauthStates.state, state),
      eq(oauthStates.provider, provider)
    ),
  });

  if (!row || row.expiresAt <= now) {
    return null;
  }

  return row;
};

export const consumeOAuthState = async (
  database: Database,
  state: string,
  provider: Provider,
  now: number
): Promise<OAuthStateRecord | null> => {
  const [row] = await database
    .delete(oauthStates)
    .where(
      and(
        eq(oauthStates.state, state),
        eq(oauthStates.provider, provider),
        gt(oauthStates.expiresAt, now)
      )
    )
    .returning();

  return row ?? null;
};

export const deleteOAuthState = async (
  database: Database,
  state: string
): Promise<void> => {
  await database.delete(oauthStates).where(eq(oauthStates.state, state));
};
