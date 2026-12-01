const DEFAULT_CLOUDINARY_FOLDER_ROOT = 'scholrmind';

/**
 * Returns the configured root folder for Cloudinary and local uploads.
 * Defaults to 'scholrmind' when CLOUDINARY_FOLDER_PREFIX is unset.
 */
export function getCloudinaryFolderRoot() {
  const raw = typeof process.env.CLOUDINARY_FOLDER_PREFIX === 'string'
    ? process.env.CLOUDINARY_FOLDER_PREFIX.trim()
    : '';
  const sanitized = raw
    .replace(/\.{2,}/g, '')
    .replace(/[^a-zA-Z0-9/_-]/g, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/');
  return sanitized || DEFAULT_CLOUDINARY_FOLDER_ROOT;
}
