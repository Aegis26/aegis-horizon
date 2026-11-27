import { withStartupMigrationLock } from "./startupMigration";

/**
 * Additive schema for the public /api/v1 contacts and activities endpoints.
 * Railway does not run drizzle-kit, so the API applies this idempotent
 * migration on startup, before it accepts requests (same as Lead Radar).
 */
export async function ensureExternalApiSchema(): Promise<void> {
  await withStartupMigrationLock("workspace:external-api", async (client) => {
    await client.query(`
      ALTER TABLE activities ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}'::jsonb;
      CREATE TABLE IF NOT EXISTS api_idempotency_keys (
        token_id uuid NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
        key text NOT NULL,
        request_hash text NOT NULL,
        status_code integer,
        response_body jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS api_idempotency_keys_pk
        ON api_idempotency_keys (token_id, key);
      CREATE INDEX IF NOT EXISTS api_idempotency_keys_created_idx
        ON api_idempotency_keys (created_at);
      CREATE INDEX IF NOT EXISTS activities_org_external_message_idx
        ON activities (org_id, external_message_id)
        WHERE external_message_id IS NOT NULL;
    `);
  });
}
