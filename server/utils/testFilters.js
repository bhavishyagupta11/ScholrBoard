/**
 * Centralized utility to filter out synthetic test accounts (E2E, smoke, manual, scholrboard.test)
 */

export const TEST_EMAIL_REGEX = /e2e|smoke|manual|scholrboard\.test/i;

/**
 * Production filtering is enabled everywhere outside NODE_ENV === 'test',
 * and can also be explicitly forced in tests via FORCE_TEST_EMAIL_FILTER=true
 * so automated suites verify production filtering semantics end-to-end.
 */
export const isTestFilterEnabled = () => {
  if (process.env.FORCE_TEST_EMAIL_FILTER === 'true') return true;
  return process.env.NODE_ENV !== 'test';
};

/**
 * Returns the standard Mongoose match query to exclude test emails.
 * Usage: User.find({ ...excludeTestUsers() })
 */
export const excludeTestUsers = () => {
  if (!isTestFilterEnabled()) {
    return {};
  }
  return {
    email: { $not: TEST_EMAIL_REGEX },
  };
};

/**
 * Resolves excluded test user ObjectIds when test filtering is active.
 */
export const getExcludedTestUserIds = async (UserModel) => {
  if (!isTestFilterEnabled()) {
    return [];
  }
  const testUsers = await UserModel.find({ email: TEST_EMAIL_REGEX }).select('_id');
  return testUsers.map((u) => u._id);
};
