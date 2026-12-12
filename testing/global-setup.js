import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateIntegrationTestDatabaseUri } from '../server/tests/helpers/testDatabaseGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default async function globalSetup() {
  validateIntegrationTestDatabaseUri(process.env.MONGODB_URI_TEST);
  execSync('node scripts/seed-test-users.js', {
    cwd: __dirname,
    stdio: 'inherit',
    env: process.env,
  });
}
