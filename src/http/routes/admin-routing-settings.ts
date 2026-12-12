import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import type { Database } from "../../db";
import {
  patchRoutingSettings,
  readRoutingSettings,
} from "../../db/repositories/routing-settings";
import { providers } from "../../db/schema";

const validateProvider = zValidator(
  "param",
  z.strictObject({ provider: z.enum(providers) })
);
const settingsPatch = z
  .partialRecord(z.enum(["pooling", "forcePrimary", "failover"]), z.boolean())
  .refine((patch) => Object.keys(patch).length > 0);

export const createRoutingSettingsRoutes = (database: Database) =>
  new Hono()
    .get("/", async (context) =>
      context.json({ settings: await readRoutingSettings(database) })
    )
    .get("/:provider", validateProvider, async (context) => {
      const { provider } = context.req.valid("param");
      const settings = await readRoutingSettings(database);
      return context.json({ settings: settings[provider] });
    })
    .patch(
      "/:provider",
      validateProvider,
      zValidator("json", settingsPatch),
      async (context) => {
        const { provider } = context.req.valid("param");
        const patch = context.req.valid("json");
        if (provider === "codex" && patch.failover)
          return context.json({ error: "Codex failover is unavailable" }, 400);
        return context.json({
          settings: await patchRoutingSettings(database, provider, patch),
        });
      }
    );
