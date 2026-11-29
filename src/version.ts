export const APP_VERSION: string =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

export const APP_COMMIT: string =
  typeof __APP_COMMIT__ !== 'undefined' ? __APP_COMMIT__ : 'dev';

export function formatAppVersion(version: string, commit?: string): string {
  const cleanVersion = version.trim().replace(/^v/i, '');
  const cleanCommit = commit?.trim();
  return cleanCommit ? `v${cleanVersion} (${cleanCommit})` : `v${cleanVersion}`;
}

export const APP_VERSION_LABEL = formatAppVersion(APP_VERSION, APP_COMMIT);
