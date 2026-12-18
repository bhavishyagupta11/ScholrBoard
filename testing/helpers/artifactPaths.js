import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Returns cross-platform screenshot, trace, and log directories under
 * SCHOLR_E2E_ARTIFACT_DIR or testing/test-results/artifacts/<suiteName>.
 */
export function ensureArtifactDirs(suiteName) {
  const root = process.env.SCHOLR_E2E_ARTIFACT_DIR || path.resolve(__dirname, '../test-results/artifacts');
  const baseDir = path.join(root, suiteName);
  const screenshotsDir = path.join(baseDir, 'screenshots');
  const tracesDir = path.join(baseDir, 'traces');
  const logsDir = path.join(baseDir, 'logs');
  for (const dir of [baseDir, screenshotsDir, tracesDir, logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { baseDir, screenshotsDir, tracesDir, logsDir };
}
