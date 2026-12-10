import { DataSource, DataSourceOptions } from 'typeorm';

/** Deliberately does not import application configuration or load dotenv. */
export function assertDisposableDatabase(raw: string, nonce: string): URL {
  if (!/^[a-f0-9]{24}$/.test(nonce || '')) {
    throw new Error('A runner-owned disposable database nonce is required');
  }
  const url = new URL(raw);
  const expectedSocket = `/tmp/opencode/grapper-tests-${nonce}/socket`;
  if (
    url.protocol !== 'postgres:' ||
    url.hostname !== 'localhost' ||
    url.pathname !== `/bo_test_${nonce}` ||
    url.searchParams.get('host') !== expectedSocket ||
    url.searchParams.size !== 1 ||
    url.username !== 'backoffice_test' ||
    url.password || url.port || url.hash
  ) {
    throw new Error('Refusing a database not owned by the isolated test runner');
  }
  return url;
}

export async function createTestDataSource(
  entities: DataSourceOptions['entities'],
  migrations: DataSourceOptions['migrations'] = [],
): Promise<DataSource> {
  const url = assertDisposableDatabase(
    process.env.BACKOFFICE_TEST_DATABASE_URL || '',
    process.env.BACKOFFICE_TEST_NONCE || '',
  );
  const source = new DataSource({
    type: 'postgres',
    host: url.searchParams.get('host'),
    port: 5432,
    ssl: false,
    username: url.username,
    database: url.pathname.slice(1),
    entities,
    migrations,
    synchronize: false,
    migrationsRun: false,
    logging: false,
  });
  return source.initialize();
}
