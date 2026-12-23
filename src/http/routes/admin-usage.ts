import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";

import { db } from "../../db";
import { readDashboardUsage } from "../../usage/usage-cache";
import { resolveUsageWindow, usageWindowQuerySchema } from "./usage-window";

export const adminUsageRoutes = new Hono().get(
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
);
