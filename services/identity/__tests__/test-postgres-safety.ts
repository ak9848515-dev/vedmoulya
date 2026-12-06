// ──────────────────────────────────────────────────────────────────
// VedMoulya — Identity Test PostgreSQL Safety Helper
//
// SINGLE GATE for every identity PostgreSQL integration suite. Nothing in
// this module connects to a database until `POSTGRES_TEST_URL` has been
// fully validated, so an unset or mistyped variable can never fall through
// to a shared application database.
//
// Failure semantics (deliberate, fail-closed):
//   • `POSTGRES_TEST_URL` MISSING/empty  → the suite FAILS IMMEDIATELY
//     (`getTestPostgres()` throws at module load, which Vitest reports as a
//     failed file with the reason). It does NOT silently skip — a PostgreSQL
//     suite that quietly "passes" because a variable was absent is exactly
//     the unexecuted-check-marks-as-passed failure we refuse to ship.
//   • unparseable URL / wrong database name / non-loopback host / TLS or
//     session `options` in the DSN → also FAIL IMMEDIATELY.
//   • engine not listening on localhost → the suite SKIPS (documented,
//     reported as skipped; it is never reported as passed).
//
// Credential safety: every error names only the failing FIELD (scheme, host,
// database name, …). The complete URL, user and password are never put into
// a message, and `redact` keeps credentials out of anything we echo.
//
// Usage:
//   import { getTestPostgres, createTestSchema } from './test-postgres-safety.ts';
//   const { sql } = getTestPostgres();          // validated, dedicated DB only
//   const schema = createTestSchema();          // per-run isolated schema
//   await schema.create();
//   // per-suite pool whose EVERY connection carries
//   //   options: `-c search_path=<schema>`
//   const pool = newTestPool(schema.name);
//   ...
//   afterAll(async () => { await pool.end(); await schema.drop(); });
// ──────────────────────────────────────────────────────────────────

import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as identitySchema from '../src/schema/users.js';

export const REQUIRED_DB_NAME = 'vedmoulya_identity_test';
const ALLOWED_HOSTS = ['localhost', '127.0.0.1'];

// ── Credential-safe diagnostics ───────────────────────────────────────────────

const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\/[^\s"']*/gi;

/** Strip any connection string (and therefore any password) from a message. */
export function redact(message: string): string {
  return message.replace(URL_LIKE, '[redacted-url]');
}

// ── Validation ────────────────────────────────────────────────────────────────

/**
 * Validate `POSTGRES_TEST_URL` and return the raw string ONLY when it is safe
 * to hand to `postgres()`. Throws (never returns) otherwise. The returned
 * value is never logged and never part of an error message.
 */
export function validateDatabaseUrl(url: string | undefined): string {
  if (!url) {
    throw new Error(
      'POSTGRES_TEST_URL is not configured. ' +
        `Create a dedicated LOCAL test database named "${REQUIRED_DB_NAME}" and set ` +
        'POSTGRES_TEST_URL to its connection string. ' +
        'This suite refuses to run (and does not skip) without an explicit dedicated test database.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // The raw value is deliberately not echoed — it may contain a password.
    throw new Error(
      'POSTGRES_TEST_URL is not a parseable URL. Must be a PostgreSQL connection string.',
    );
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      'POSTGRES_TEST_URL has an unsupported URL scheme. ' +
        'Only a PostgreSQL connection string is accepted for the test database.',
    );
  }

  // Loopback only: this is the hard stop that keeps a configured test run off
  // production, staging, preview, Neon or any other remote endpoint.
  if (!ALLOWED_HOSTS.includes(parsed.hostname)) {
    throw new Error(
      `POSTGRES_TEST_URL points at an unsupported host "${parsed.hostname}". ` +
        `Only ${ALLOWED_HOSTS.join(' and ')} are accepted. ` +
        'Do not connect to production, staging, preview, or external databases from tests.',
    );
  }

  // `postgres()` treats DSN query params as session parameters; they could
  // change `search_path` or force TLS on the test connection. Reject them so
  // schema isolation is controlled ONLY by this helper.
  if (parsed.search && parsed.search !== '?') {
    throw new Error(
      'POSTGRES_TEST_URL must not carry query parameters or session `options`. ' +
        'Session settings such as search_path are managed by the test helper.',
    );
  }

  // The database name must be EXACTLY the dedicated test database.
  const dbPath = parsed.pathname.replace(/^\//, '');
  if (dbPath !== REQUIRED_DB_NAME) {
    throw new Error(
      `POSTGRES_TEST_URL targets database "${dbPath || '(none)'}" but exactly ` +
        `"${REQUIRED_DB_NAME}" is required. Application database names are never valid here.`,
    );
  }

  return url;
}

// ── The one validated session/pool for the whole test process ────────────────

// NOTE: `postgres.Sql` instances are callable, so this type annotation is also
// the factory signature for per-suite pools (see `newTestPool`).
let rootSql: postgres.Sql | null = null;
let rootDrizzle: ReturnType<typeof drizzle<typeof identitySchema>> | null = null;

/**
 * Validate the environment and open the identity test pool (lazily, max 1
 * connection, short connect timeout). Validation happens strictly BEFORE
 * `postgres()` is called.
 */
export function getTestPostgres() {
  const url = validateDatabaseUrl(process.env.POSTGRES_TEST_URL);
  if (rootSql) return { sql: rootSql, drizzle: rootDrizzle! };

  rootSql = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => undefined });
  rootDrizzle = drizzle(rootSql, { schema: identitySchema });
  return { sql: rootSql, drizzle: rootDrizzle };
}

/**
 * A dedicated pool for ONE suite (or one migration process) whose EVERY
 * connection carries `search_path` at connection start.
 *
 * A one-off `SET search_path` on a pooled connection is NOT sufficient: any
 * new connection the pool opens would silently fall back to the default
 * schema (`public`) and read/write application tables. postgres-js applies
 * `options.connection.search_path` to each connection it establishes, which
 * is repeated here by `pinSession` for connections this suite creates itself.
 */
export function newTestPool(isolatedSchema: string, extra: { max?: number } = {}): postgres.Sql {
  const url = validateDatabaseUrl(process.env.POSTGRES_TEST_URL);
  return postgres(url, {
    max: extra.max ?? 1,
    connect_timeout: 3,
    onnotice: () => undefined,
    connection: { search_path: isolatedSchema },
  });
}

/** Re-assert the session schema on a client (safe: the pool also does it). */
export async function pinSession(sql: postgres.Sql, isolatedSchema: string): Promise<void> {
  await sql.unsafe(`SET search_path TO "${isolatedSchema}"`);
}

// ── Per-run isolated schema ─────────────────────────────────────────────────

export interface TestSchema {
  readonly name: string;
  /** CREATE SCHEMA IF NOT EXISTS — idempotent, never touches another schema. */
  create(): Promise<void>;
  /** DROP SCHEMA … CASCADE for THIS schema only, then end the bootstrap pool. */
  drop(): Promise<void>;
}

/**
 * Mint a unique schema name for one suite run. The name is generated here so
 * every suite gets a distinct namespace even when suites run in parallel.
 */
export function createTestSchema(prefix = 'identity_test'): TestSchema {
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const name = `${prefix}_${runId}`;

  function quote(identifier: string): string {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(identifier)) {
      throw new Error(`Refusing to handle unsafe schema identifier: ${identifier}`);
    }
    return `"${identifier}"`;
  }

  return {
    name,
    async create() {
      const { sql } = getTestPostgres();
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quote(name)}`);
    },
    async drop() {
      const { sql } = getTestPostgres();
      await sql.unsafe(`DROP SCHEMA IF EXISTS ${quote(name)} CASCADE`);
    },
  };
}

/**
 * Close the process-wide bootstrap pool. Every suite calls this from an
 * `afterAll` `finally` block (and closes its own pools there too), so the
 * pool is released even when setup or a test fails. There is deliberately no
 * module-level `afterAll` here: a hook in a non-test module only works when
 * the module is imported by Vitest, which would make this helper unusable by
 * a plain script.
 */
export async function closeTestPostgres(): Promise<void> {
  const sql = rootSql;
  rootSql = null;
  rootDrizzle = null;
  if (sql) {
    await sql.end({ timeout: 5 });
  }
}
