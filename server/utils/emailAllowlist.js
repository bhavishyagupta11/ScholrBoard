import { emailPattern } from './emailPattern.js';
import { getCloudinaryFolderRoot } from './cloudinaryFolder.js';
import { extractMongoDatabaseName } from './mongoUri.js';

const STAGING_TOKEN_PATTERN = /(^|[-_.])staging($|[-_.])/i;

export const extractEmailAddress = (recipient) => {
  const raw = String(recipient || '').trim();
  const bracketMatch = raw.match(/<([^<>]+)>/);
  return (bracketMatch ? bracketMatch[1] : raw).trim().toLowerCase();
};

const hasStagingHostname = (rawUrls) => {
  if (typeof rawUrls !== 'string' || !rawUrls.trim()) return false;
  return rawUrls
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .some((entry) => {
      try {
        const hostname = new URL(entry).hostname.toLowerCase();
        return STAGING_TOKEN_PATTERN.test(hostname);
      } catch {
        return STAGING_TOKEN_PATTERN.test(entry);
      }
    });
};

/**
 * Identifies whether the active runtime targets a staging environment
 * (explicit APP_ENV/DEPLOY_ENV/NODE_ENV=staging, EMAIL_ALLOWLIST_REQUIRED=true,
 * staging Cloudinary folder root, staging MongoDB database, or staging host/origin)
 * while leaving production configurations unaffected.
 */
export function isStagingEnvironment() {
  const explicit = [
    process.env.APP_ENV,
    process.env.DEPLOY_ENV,
    process.env.ENVIRONMENT,
    process.env.NODE_ENV,
  ]
    .filter((v) => typeof v === 'string')
    .map((v) => v.trim().toLowerCase());

  if (explicit.includes('staging')) return true;
  if (String(process.env.EMAIL_ALLOWLIST_REQUIRED || '').trim().toLowerCase() === 'true') {
    return true;
  }

  const folderRoot = getCloudinaryFolderRoot();
  if (folderRoot !== 'scholrmind' && STAGING_TOKEN_PATTERN.test(folderRoot)) {
    return true;
  }

  const dbName = extractMongoDatabaseName(process.env.MONGODB_URI);
  if (dbName && STAGING_TOKEN_PATTERN.test(dbName)) {
    return true;
  }

  const renderSignals = [
    process.env.RENDER_SERVICE_NAME,
    process.env.RENDER_EXTERNAL_HOSTNAME,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .some((signal) => STAGING_TOKEN_PATTERN.test(signal.trim()));
  if (renderSignals) return true;

  if (
    hasStagingHostname(process.env.RENDER_EXTERNAL_URL) ||
    hasStagingHostname(process.env.CLIENT_ORIGIN)
  ) {
    return true;
  }

  return false;
}

/**
 * Inspects EMAIL_ALLOWED_RECIPIENTS without ever throwing on raw values or
 * exposing configured recipient addresses.
 * Returns { status: 'missing' | 'empty' | 'malformed' | 'valid', valid, recipients, invalidCount }.
 */
export function inspectEmailAllowlist(raw = process.env.EMAIL_ALLOWED_RECIPIENTS) {
  if (raw === undefined || raw === null) {
    return { status: 'missing', valid: false, recipients: new Set(), invalidCount: 0 };
  }
  if (typeof raw !== 'string') {
    return { status: 'malformed', valid: false, recipients: new Set(), invalidCount: 1 };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { status: 'empty', valid: false, recipients: new Set(), invalidCount: 0 };
  }

  const segments = trimmed
    .split(/[,;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    return { status: 'empty', valid: false, recipients: new Set(), invalidCount: 0 };
  }

  const tokens = [];
  let syntaxErrors = 0;
  for (const segment of segments) {
    if (/^[^<>@]*<[^<>]+>$/.test(segment)) {
      tokens.push(segment);
    } else if (segment.includes('<') || segment.includes('>')) {
      syntaxErrors += 1;
    } else {
      tokens.push(...segment.split(/\s+/).filter(Boolean));
    }
  }

  const recipients = new Set();
  for (const token of tokens) {
    const addr = extractEmailAddress(token);
    if (!addr || !emailPattern.test(addr)) {
      syntaxErrors += 1;
    } else {
      recipients.add(addr);
    }
  }

  if (syntaxErrors > 0) {
    return { status: 'malformed', valid: false, recipients: new Set(), invalidCount: syntaxErrors };
  }
  if (recipients.size === 0) {
    return { status: 'empty', valid: false, recipients: new Set(), invalidCount: 0 };
  }

  return { status: 'valid', valid: true, recipients, invalidCount: 0 };
}

/**
 * Enforces fail-closed startup validation on staging services when
 * EMAIL_ALLOWED_RECIPIENTS is missing, empty, or malformed.
 */
export function validateStagingEmailAllowlist() {
  const inspection = inspectEmailAllowlist();
  if (isStagingEnvironment() && !inspection.valid) {
    throw new Error(
      `[FATAL] Staging environment requires a valid non-empty EMAIL_ALLOWED_RECIPIENTS allowlist (status: ${inspection.status}). Refusing to start.`
    );
  }
  return inspection;
}
