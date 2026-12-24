import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import { db } from "../../db";
import { readCapacity } from "../../domain/providers/capacity";
import { readDailyUsage, readDashboardUsage } from "../../usage/usage-cache";
import {
  idListSchema,
  resolveUsageWindow,
  usageDaysSchema,
  usageWindowQuerySchema,
  utcOffsetMinutesSchema,
} from "./usage-window";

const dailyUsageQuerySchema = z.strictObject({
  days: usageDaysSchema,
  utcOffsetMinutes: utcOffsetMinutesSchema,
  keyIds: idListSchema.optional(),
  accountIds: idListSchema.optional(),
});

export const adminUsageRoutes = new Hono()
  .get("/capacity", async (context) =>
    context.json(await readCapacity(db, Date.now()))
  )
  .get(
    "/dashboard",
    zValidator("query", usageWindowQuerySchema),
    async (context) => {
      const query = context.req.valid("query");
      const { windowMs, now, since } = resolveUsageWindow(query.windowMs);
      const data = await readDashboardUsage(db, since, windowMs);

      return context.json({
        windowMs,
        since,
        now,
        ...data,
      });
    }
  )
  .get(
    "/daily",
    zValidator("query", dailyUsageQuerySchema),
    async (context) => {
      const { days, utcOffsetMinutes, keyIds, accountIds } =
        context.req.valid("query");
      const now = Date.now();
      const usage = await readDailyUsage(db, {
        days,
        now,
        utcOffsetMinutes,
        ...(keyIds ? { apiKeyIds: keyIds } : {}),
        ...(accountIds ? { accountIds } : {}),
      });
      return context.json({ days, utcOffsetMinutes, now, ...usage });
    }
  );
