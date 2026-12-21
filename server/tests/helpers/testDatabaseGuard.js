// Destructive suites operate only on a per-run database on a dedicated loopback replica.
export function validateIntegrationTestDatabaseUri(uri, env = process.env) {
  const id = env.SCHOLR_TEST_RUN_ID;
  if (!id || !/^[a-z0-9]{8,24}$/.test(id) || env.NODE_ENV !== 'test') {
    throw new Error('A disposable test run ID and NODE_ENV=test are required.');
  }
  const hint = 'Expected the explicitly selected loopback database and replica for this test run.';
  if (!uri || typeof uri !== 'string' || uri !== env.MONGODB_URI_TEST || uri !== env.MONGODB_URI) {
    throw new Error(hint);
  }
  let url;
  try { url = new URL(uri); } catch { throw new Error(hint); }
  const names = ['e2e', 'integration'].map(kind => 'scholrboard_' + kind + '_' + id);
  const name = url.pathname.slice(1);
  if (url.protocol !== 'mongodb:' || url.hostname !== '127.0.0.1' || !url.port ||
      !names.includes(name) || url.hash || url.searchParams.size !== 2 ||
      url.searchParams.get('directConnection') !== 'true' || url.searchParams.get('replicaSet') !== 'qa_' + id) {
    throw new Error(hint);
  }
  return name;
}
