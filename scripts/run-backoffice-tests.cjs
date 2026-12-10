const { spawnSync } = require('node:child_process');
const { readdirSync, mkdirSync, rmSync, existsSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { randomBytes } = require('node:crypto');

const root = resolve(__dirname, '..');
const integration = process.argv.includes('--integration');
const nonce = randomBytes(12).toString('hex');
const directory = `/tmp/opencode/grapper-tests-${nonce}`;
const socket = join(directory, 'socket');
const database = `bo_test_${nonce}`;
const bin = process.env.BACKOFFICE_POSTGRES_BIN || '/usr/lib/postgresql/16/bin';
const env = { ...process.env, NODE_ENV: 'test', TS_NODE_TRANSPILE_ONLY: 'true' };
// Never inherit a database target supplied by the caller.
delete env.BACKOFFICE_TEST_DATABASE_URL;
delete env.BACKOFFICE_TEST_NONCE;
for (const key of Object.keys(env)) {
  if (/^(DATABASE_|WAITLIST_DATABASE_|PG)/.test(key) || key === 'DATABASE_URL') delete env[key];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}

function discover(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? discover(path) : entry.name.endsWith('.test.ts') ? [path] : [];
  }).sort();
}

async function main() {
  let started = false;
  const cleanup = () => {
    if (started) {
      // Only stop the private cluster this process created, never the owner's server.
      run(join(bin, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop']);
      started = false;
    }
    if (integration) rmSync(directory, { recursive: true, force: true });
  };
  const interrupt = () => { try { cleanup(); } finally { process.exit(130); } };
  const terminate = () => { try { cleanup(); } finally { process.exit(143); } };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    if (integration) {
      if (!existsSync(join(bin, 'initdb'))) throw new Error(`PostgreSQL binaries missing at ${bin}`);
      mkdirSync(socket, { recursive: true, mode: 0o700 });
      run(join(bin, 'initdb'), ['-D', join(directory, 'data'), '-U', 'backoffice_test', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
      run(join(bin, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'postgres.log'),
        '-o', `-k ${socket} -c listen_addresses='' -c fsync=off`, '-w', 'start']);
      started = true;
      const { Client } = require('pg');
      const client = new Client({
        host: socket, port: 5432, user: 'backoffice_test', database: 'postgres',
        password: '', ssl: false, connectionTimeoutMillis: 3000,
      });
      await client.connect();
      try { await client.query(`CREATE DATABASE "${database}"`); } finally { await client.end(); }
      env.BACKOFFICE_TEST_NONCE = nonce;
      env.BACKOFFICE_TEST_DATABASE_URL =
        `postgres://backoffice_test@localhost/${database}?host=${encodeURIComponent(socket)}`;
    }
    const tests = discover(join(__dirname, 'tests'));
    if (!tests.length) throw new Error('No back-office tests discovered');
    run(process.execPath, [...process.execArgv, '--test', '--test-concurrency=1',
      '-r', 'ts-node/register/transpile-only', '-r', './tsconfig-paths-bootstrap.js', ...tests]);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
    cleanup();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
