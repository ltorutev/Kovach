import { describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from '../../src/config.js';

const base = {
  POSTGRES_USER: 'kovach',
  POSTGRES_PASSWORD: 's3cret',
  POSTGRES_DB_NAME: 'kovach',
  POSTGRES_DB_HOST: 'localhost:5433',
};

describe('loadDatabaseConfig', () => {
  it('splits host and port', () => {
    expect(loadDatabaseConfig(base)).toEqual({
      host: 'localhost',
      port: 5433,
      user: 'kovach',
      password: 's3cret',
      database: 'kovach',
    });
  });

  it('defaults to port 5432 when the host has none', () => {
    expect(loadDatabaseConfig({ ...base, POSTGRES_DB_HOST: 'db.internal' })).toMatchObject({
      host: 'db.internal',
      port: 5432,
    });
  });

  it('accepts a bracketed IPv6 host', () => {
    expect(loadDatabaseConfig({ ...base, POSTGRES_DB_HOST: '[::1]:5433' })).toMatchObject({ host: '::1', port: 5433 });
  });

  it('lists the missing variables by name', () => {
    expect(() => loadDatabaseConfig({ ...base, POSTGRES_USER: '', POSTGRES_DB_NAME: undefined })).toThrow(
      'Missing database environment variables: POSTGRES_USER, POSTGRES_DB_NAME.',
    );
  });

  it.each(['localhost:0', 'localhost:70000', 'a:b:5432', ':5432'])('rejects the host %s', (host) => {
    expect(() => loadDatabaseConfig({ ...base, POSTGRES_DB_HOST: host })).toThrow(/POSTGRES_DB_HOST/);
  });

  it('never puts the password in an error', () => {
    const attempt = () => loadDatabaseConfig({ ...base, POSTGRES_DB_HOST: 'localhost:0' });
    expect(attempt).toThrow(/POSTGRES_DB_HOST/);
    expect(attempt).not.toThrow(/s3cret/);
  });
});
