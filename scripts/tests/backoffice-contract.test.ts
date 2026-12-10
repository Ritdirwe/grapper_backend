import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { assertDisposableDatabase, createTestDataSource } from './helpers/disposable-database';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import databaseConfig from '../../src/config/database.config';

test('database mutation guard rejects production and unowned local targets', () => {
  for (const url of [
    'postgres://postgres:password@api.grapper.net/grapper_marketplace',
    'postgres://postgres@localhost/grapper_marketplace',
    'postgres://postgres@localhost/bo_test_example',
  ]) {
    assert.throws(() => assertDisposableDatabase(url, 'example'));
  }
});

test('mutation guard accepts only the nonce-bound private socket and database', () => {
  const nonce = 'a'.repeat(24);
  const url = `postgres://backoffice_test@localhost/bo_test_${nonce}?host=${encodeURIComponent(`/tmp/opencode/grapper-tests-${nonce}/socket`)}`;
  assert.equal(assertDisposableDatabase(url, nonce).pathname, `/bo_test_${nonce}`);
  for (const target of [
    url.replace('localhost', 'remote.example'),
    url.replace('backoffice_test@', 'postgres@'),
    `${url}&sslmode=disable`,
    url.replace('%2Fsocket', '%2Fother'),
    url.replace(`bo_test_${nonce}`, 'grapper_marketplace'),
  ]) assert.throws(() => assertDisposableDatabase(target, nonce));
});

test('Node test runner propagates a deliberately failing assertion', () => {
  const dir = mkdtempSync('/tmp/opencode/backoffice-runner-proof-');
  try {
    const file = join(dir, 'deliberately-failing.test.cjs');
    writeFileSync(file, "require('node:test')('sentinel', () => require('node:assert/strict').equal(1, 2));\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /not ok.*sentinel/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server restart does not automatically synchronize proposed schema changes', () => {
  const previous = { node: process.env.NODE_ENV, synchronize: process.env.DATABASE_SYNCHRONIZE };
  try {
    process.env.NODE_ENV = 'development';
    delete process.env.DATABASE_SYNCHRONIZE;
    assert.equal(databaseConfig().synchronize, false);
    process.env.DATABASE_SYNCHRONIZE = 'true';
    assert.equal(databaseConfig().synchronize, true);
    process.env.NODE_ENV = 'production';
    assert.equal(databaseConfig().synchronize, false);
  } finally {
    if (previous.node === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous.node;
    if (previous.synchronize === undefined) delete process.env.DATABASE_SYNCHRONIZE;
    else process.env.DATABASE_SYNCHRONIZE = previous.synchronize;
  }
});

test('private PostgreSQL commits and rolls back without application configuration', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource([]);
  try {
    await source.query('CREATE TEMP TABLE harness_probe (id integer)');
    await source.transaction(async manager => {
      await manager.query('CREATE TABLE harness_commit_probe (id integer)');
      await manager.query('INSERT INTO harness_commit_probe VALUES (1)');
    });
    await assert.rejects(source.transaction(async manager => {
      await manager.query('INSERT INTO harness_commit_probe VALUES (2)');
      throw new Error('rollback sentinel');
    }), /rollback sentinel/);
    assert.deepEqual(await source.query('SELECT id FROM harness_commit_probe'), [{ id: 1 }]);
    await source.query('DROP TABLE harness_commit_probe');
  } finally {
    await source.destroy();
  }
});
