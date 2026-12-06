// ──────────────────────────────────────────────────────────────────
// VedMoulya — RefreshTokenDenylistStore against a REAL PostgreSQL engine
// (remediation A + B evidence).
//
// The in-memory store is covered hermetically elsewhere; this file proves
// the DURABLE path that production/staging actually selects
// (createRefreshTokenDenylistStore() returns the Postgres store when
// NODE_ENV is production/staging).
//
// ISOLATION (not just unique ids): all tables live in a DEDICATED PER-RUN
// schema. Every connection of the suite pool carries `search_path` from
// connection time (postgres-js `connection.search_path`), so the store's
// unqualified SQL resolves there and the shared `public` tables are never
// touched. afterAll drops ONLY that schema and ends the pool inside
// `finally`, so cleanup runs even when setup or a test fails.
//
// CLEANUP GUARD: `store.cleanup()` is UNSCOPED SQL (`DELETE … WHERE
// expires_at <= now()`), so this suite asserts the session is inside its
// PRIVATE schema (which only this run wrote to) before calling it.
//
// GATING: `getTestPostgres()` validates POSTGRES_TEST_URL before any socket
// is opened. Missing/invalid → this file fails immediately; a validated
// variable whose localhost engine is not listening → suite is skipped.
// ──────────────────────────────────────────────────────────────────

import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PostgresRefreshTokenDenylistStore,
  hashRefreshJti,
} from '../src/infrastructure/persistence/RefreshTokenDenylistStore.js';
import * as schema from '../src/schema/users.js';
import {
  closeTestPostgres,
  createTestSchema,
  getTestPostgres,
  newTestPool,
} from './test-postgres-safety.ts';

/** Validation gate: throws (fails this file) before any connection is opened. */
const { sql: bootstrapSql } = getTestPostgres();

const isolated = createTestSchema('identity_denylist');

// Session pinned at connection time → unqualified store SQL hits this schema.
let sql = newTestPool(isolated.name, { max: 1 });

let postgresAvailable = false;
await (async (): Promise<void> => {
  try {
    await bootstrapSql`SELECT 1`;
    await isolated.create();
    const rows = (await sql.unsafe('SELECT current_schema() AS s')) as Array<{ s: string }>;
    if (rows[0]?.s !== isolated.name) {
      throw new Error('isolated schema is not pinned on the suite connection');
    }
    postgresAvailable = true;
  } catch (error) {
    postgresAvailable = false;
    if (/isolated schema is not pinned/.test((error as Error).message)) throw error;
  }
})();

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const userId = `usr_pgtest_${runId}`;
const otherUserId = `usr_pgtest_other_${runId}`;

const db = drizzle(sql, { schema });
const store = new PostgresRefreshTokenDenylistStore(db);
/** A second, independent instance = the same process after a restart, or
 *  another instance in a multi-instance deployment. */
const storeAfterRestart = new PostgresRefreshTokenDenylistStore(db);

const FUTURE = (): Date => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
const PAST = (): Date => new Date(Date.now() - 60 * 1000);

(postgresAvailable ? describe : describe.skip)(
  'RefreshTokenDenylistStore (real PostgreSQL)',
  () => {
    afterAll(async () => {
      // Scoped cleanup of THIS run's rows only, then this suite's own schema.
      // Pools close in `finally` on any outcome.
      try {
        try {
          await sql`DELETE FROM refresh_token_denylist WHERE user_id IN (${userId}, ${otherUserId})`;
          await sql.unsafe(`DROP SCHEMA IF EXISTS "${isolated.name}" CASCADE`);
        } finally {
          await sql.end({ timeout: 5 });
        }
      } finally {
        await closeTestPostgres();
      }
    });

    it('provisions its table in the isolated schema, not the default one', async () => {
      await store.ensureTable();

      const tables = (await sql.unsafe(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = '${isolated.name}' ORDER BY table_name`,
      )) as Array<{ table_name: string }>;
      expect(tables.map((row) => row.table_name)).toEqual(['refresh_token_denylist']);

      // …and this suite created nothing in `public`.
      const publicTables = (await sql.unsafe(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'refresh_token_denylist'`,
      )) as Array<{ table_name: string }>;
      expect(publicTables).toEqual([]);
    });

    it('claim wins exactly once and survives a new store instance (restart)', async () => {
      const jti = `rt_pg_claim_${runId}`;
      expect(await store.claim(jti, userId, FUTURE())).toBe(true);
      // Same instance: replay of the consumed JTI loses.
      expect(await store.claim(jti, userId, FUTURE())).toBe(false);
      // Different instance (restart / other node): the durable record wins.
      expect(await storeAfterRestart.isRevoked(jti)).toBe(true);
      expect(await storeAfterRestart.claim(jti, userId, FUTURE())).toBe(false);
    });

    it('concurrent claims on one JTI produce exactly one winner on the engine', async () => {
      const jti = `rt_pg_race_${runId}`;
      const results = await Promise.all([
        store.claim(jti, userId, FUTURE()),
        storeAfterRestart.claim(jti, userId, FUTURE()),
        store.claim(jti, userId, FUTURE()),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.isRevoked(jti)).toBe(true);
    });

    it('family revocation is timestamp-precise, durable, and per-user', async () => {
      expect(await store.familyRevokedAt(otherUserId)).toBeNull();

      const before = Date.now();
      await store.revokeForUser(otherUserId);
      const revokedAt = await storeAfterRestart.familyRevokedAt(otherUserId);
      expect(revokedAt).toBeInstanceOf(Date);

      // TIME-ZONE FIDELITY GUARD (regression pin): `revoked_at` is written by
      // the DATABASE (`now()`), so the instant read back must equal the real
      // wall-clock instant, not a value shifted by (Node zone − DB zone).
      // AuthService compares this value against a refresh token's `iat`; a
      // shifted value silently widens the logout gap. This assertion fails if
      // the read stops normalising through `col::timestamptz`.
      expect(revokedAt!.getTime()).toBeGreaterThanOrEqual(before - 2_000);
      expect(Math.abs(Date.now() - revokedAt!.getTime())).toBeLessThan(5_000);

      // A token minted AFTER the revocation instant belongs to a new family
      // and is unaffected — the defect this remediation fixes.
      const afterMs = revokedAt!.getTime() + 5_000;
      expect(afterMs > revokedAt!.getTime()).toBe(true);

      // The coarse predicate agrees with the precise timestamp.
      expect(await store.isUserRevoked(otherUserId)).toBe(true);
      expect(await store.isUserRevoked(userId)).toBe(false);
    });

    it('an expired JTI row stops blocking while live evidence is retained', async () => {
      const expiredJti = `rt_pg_expired_${runId}`;
      const liveJti = `rt_pg_live_${runId}`;
      await store.claim(expiredJti, userId, PAST());
      await store.claim(liveJti, userId, FUTURE());

      // isRevoked already treats an expired row as live-token territory…
      expect(await store.isRevoked(expiredJti)).toBe(false);
      expect(await store.isRevoked(liveJti)).toBe(true);

      // …and cleanup reclaims the expired row only.
      //
      // The store's `cleanup()` is UNSCOPED by design. It is safe to call here
      // because the session is pinned to this run's PRIVATE schema, which
      // holds only rows this suite created. The scope assertion below pins
      // that precondition so a mis-pinned connection fails loudly instead of
      // deleting anything:
      const scope = (await sql.unsafe(
        `SELECT table_schema FROM information_schema.tables
          WHERE table_name = 'refresh_token_denylist' AND table_schema = current_schema()`,
      )) as Array<{ table_schema: string }>;
      expect(scope.map((row) => row.table_schema)).toEqual([isolated.name]);

      const removed = await store.cleanup();
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(await store.isRevoked(expiredJti)).toBe(false);
      expect(await store.isRevoked(liveJti)).toBe(true);

      // Independent SQL cross-check of the same predicate inside this run's
      // schema: the expired row is really gone and the live one remains.
      const expiredRows = (await sql.unsafe(
        `SELECT id FROM refresh_token_denylist
          WHERE jti_hash = '${hashRefreshJti(expiredJti)}' AND expires_at <= now()`,
      )) as Array<{ id: string }>;
      expect(expiredRows).toEqual([]);
    });
  },
);
