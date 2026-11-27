import { createHash } from "node:crypto";
import express, { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { apiIdempotencyKeys, db } from "@workspace/db";
import { requireApiToken } from "../middlewares/apiToken";
import { acquireOrganizationMutationLock } from "../middlewares/auth";
import { callActivityInput, contactUpsertInput, validationDetails } from "../lib/externalApiInput";
import { ExternalApiError, logCall, upsertContact } from "../services/externalApi";

/**
 * Public machine API for other Aegis apps (e.g. Aegis Nexis). Authenticated
 * with per-organization API tokens created in Settings; never with sessions.
 * Mounted before the global JSON parser so every failure is JSON.
 */
const router: IRouter = Router();
const IDEMPOTENCY_TTL_HOURS = 24;
const STALE_IN_PROGRESS_MINUTES = 5;

function fail(res: Response, status: number, code: string, error: string, details?: unknown) {
  res.status(status).json({ error, code, ...(details ? { details } : {}) });
}

router.use(express.json({ limit: "64kb", strict: true }));
router.use((req, res, next) => {
  if (req.method === "POST" && !req.is("application/json")) {
    fail(res, 415, "unsupported_media_type", "Content-Type must be application/json");
    return;
  }
  next();
});

function requirePermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = req.currentApiToken!;
    if (!token.permissions.includes(permission)) {
      fail(res, 403, "insufficient_permissions", `API key lacks the ${permission} permission`);
      return;
    }
    if (!(await acquireOrganizationMutationLock(req, res, token.orgId))) return;
    next();
  };
}

type Handler<T> = (orgId: string, tokenId: string, input: T) => Promise<{ status: "created" | "updated" }>;

function endpoint<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, handler: Handler<T>) {
  return async (req: Request, res: Response): Promise<void> => {
    const token = req.currentApiToken!;
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, 400, "validation_error", "Request body is invalid", validationDetails(parsed.error));
      return;
    }
    const key = req.get("Idempotency-Key");
    if (key !== undefined && (key.length < 1 || key.length > 255)) {
      fail(res, 400, "invalid_idempotency_key", "Idempotency-Key must be 1-255 characters");
      return;
    }
    const requestHash = createHash("sha256")
      .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body)}`).digest("hex");

    if (key) {
      // Opportunistic cleanup keeps the replay table small.
      await db.delete(apiIdempotencyKeys).where(or(
        lt(apiIdempotencyKeys.createdAt, sql`now() - make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`),
        and(isNull(apiIdempotencyKeys.statusCode),
          lt(apiIdempotencyKeys.createdAt, sql`now() - make_interval(mins => ${STALE_IN_PROGRESS_MINUTES})`)),
      ));
      const [claimed] = await db.insert(apiIdempotencyKeys)
        .values({ tokenId: token.id, key, requestHash })
        .onConflictDoNothing().returning();
      if (!claimed) {
        const [prior] = await db.select().from(apiIdempotencyKeys)
          .where(and(eq(apiIdempotencyKeys.tokenId, token.id), eq(apiIdempotencyKeys.key, key)));
        if (!prior) {
          fail(res, 409, "idempotency_conflict", "Idempotency-Key is being reset; retry the request");
        } else if (prior.requestHash !== requestHash) {
          fail(res, 422, "idempotency_key_reused", "Idempotency-Key was already used with a different request");
        } else if (prior.statusCode === null) {
          fail(res, 409, "request_in_progress", "A request with this Idempotency-Key is still processing; retry shortly");
        } else {
          res.set("Idempotent-Replayed", "true").status(prior.statusCode).json(prior.responseBody);
        }
        return;
      }
    }

    let status: number;
    let body: unknown;
    try {
      const result = await handler(token.orgId, token.id, parsed.data);
      status = result.status === "created" ? 201 : 200;
      body = result;
    } catch (error) {
      if (key) {
        await db.delete(apiIdempotencyKeys)
          .where(and(eq(apiIdempotencyKeys.tokenId, token.id), eq(apiIdempotencyKeys.key, key)));
      }
      if (error instanceof ExternalApiError) {
        fail(res, error.status, error.code, error.message);
        return;
      }
      throw error;
    }
    if (key) {
      await db.update(apiIdempotencyKeys).set({ statusCode: status, responseBody: body })
        .where(and(eq(apiIdempotencyKeys.tokenId, token.id), eq(apiIdempotencyKeys.key, key)));
    }
    res.status(status).json(body);
  };
}

router.post("/contacts/upsert", requireApiToken, requirePermission("contacts:write"),
  endpoint(contactUpsertInput, upsertContact));
router.post("/activities", requireApiToken, requirePermission("activities:write"),
  endpoint(callActivityInput, logCall));

router.use((_req, res) => fail(res, 404, "not_found", "Endpoint not found"));

router.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  const type = (error as { type?: string } | null)?.type;
  if (type === "entity.parse.failed") {
    fail(res, 400, "invalid_json", "Request body is not valid JSON");
  } else if (type === "entity.too.large") {
    fail(res, 413, "payload_too_large", "Request body exceeds 64 KB");
  } else {
    req.log?.error?.({ err: error }, "Public API request failed");
    if (!res.headersSent) fail(res, 500, "internal_error", "Internal server error");
  }
});

export default router;
