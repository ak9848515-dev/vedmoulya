// Create the missing identity database in the Docker Postgres.
// Uses the `postgres` driver already installed in the workspace.
// Non-loopback LAN IP or localhost.
// Run: node scripts/vm-create-identity-db.mjs
import postgres from 'postgres';

// adminUrl uses the vedmoulya user which is the default postgres user in docker-compose.
// The vedmoulya user has permission to create databases in the dev environment.
const adminUrl = 'postgres://vedmoulya:vedmoula-dev@localhost:5432/postgres';
const sql = postgres(adminUrl, { ssl: false, max: 1, connect_timeout: 10 });

async function main() {
  try {
    await sql`SELECT 1`; // verify connectivity
    console.log('Connected to PostgreSQL successfully');

    const existing = await sql`SELECT datname FROM pg_database WHERE datistemplate = false`;
    console.log('Existing databases:', existing.map((r) => r.datname).join(', '));

    // Create the identity database
    const needed = ['vedmoulya_identity'];
    for (const db of needed) {
      try {
        await sql.unsafe(`CREATE DATABASE ${db}`);
        console.log(`CREATED: ${db}`);
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        if (msg.includes('42P04') || msg.includes('already exists')) {
          console.log(`EXISTS (skip): ${db}`);
        } else {
          console.log(`ERROR ${db}: ${msg.slice(0, 200)}`);
        }
      }
    }

    console.log('Identity database setup complete.');
  } catch (e) {
    console.error('Failed to connect to PostgreSQL:', e);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

// Typed so ESLint does not force a `: unknown` annotation into plain JS.
/** @type {(reason: unknown) => void} */
function reportUnexpectedFailure(e) {
  console.error('Unexpected failure:', e);
  process.exit(1);
}

main().catch(reportUnexpectedFailure);
