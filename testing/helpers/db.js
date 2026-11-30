import mongoose from 'mongoose';
import { validateIntegrationTestDatabaseUri } from '../../server/tests/helpers/testDatabaseGuard.js';

export async function resetDB() {
  const uri = process.env.MONGODB_URI_TEST;
  const name = validateIntegrationTestDatabaseUri(uri);
  if (name !== 'scholrboard_e2e_' + process.env.SCHOLR_TEST_RUN_ID) {
    throw new Error('Browser reset requires the current disposable E2E database.');
  }
  for (const target of [process.env.E2E_API_URL, process.env.E2E_BASE_URL]) {
    if (!target || !['127.0.0.1', 'localhost'].includes(new URL(target).hostname)) {
      throw new Error('Explicit loopback browser and API targets are required.');
    }
  }
  const collections = [
    'activities',
    'applications',
    'opportunities',
    'scholarships',
    'announcements',
    'notifications',
    'odrequests',
    'auditlogs',
    'aichathistories',
    'learningprogresses',
    'analytics',
    'resumeanalyses',
    'events',
    'supporttickets',
    'supportticketmessages'
  ];

  // Never reuse a global connection opened by another test or application.
  const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    if (connection.name !== name || hello.setName !== 'qa_' + process.env.SCHOLR_TEST_RUN_ID) {
      throw new Error('Connected test replica identity differs from the selected run.');
    }
    for (const collection of collections) {
      await connection.db.collection(collection).deleteMany({});
    }
  } finally {
    await connection.close();
  }
}
