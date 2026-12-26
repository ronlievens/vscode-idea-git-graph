import { minimatch } from 'minimatch';
import { isAbsolute } from 'node:path';

export function isProtectedBranch(patterns: string[], ...branches: string[]) {
  return patterns.some(pattern => branches.some(branch => branch === pattern ||
    minimatch(branch, pattern, { nonegate: true, nocomment: true, nobrace: true, noext: true })));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Bound aggregate work before individual message handlers inspect their fields.
export function isWebviewMessage(value: unknown): value is Record<string, unknown> {
  let remaining = 16 * 1024 * 1024;
  let nodes = 200000;
  function bounded(item: unknown, depth: number): boolean {
    if (--nodes < 0 || depth > 16) return false;
    if (typeof item === 'string') return (remaining -= item.length) >= 0;
    if (Array.isArray(item)) return item.length <= nodes && item.every(child => bounded(child, depth + 1));
    if (isRecord(item)) {
      for (const key of Object.keys(item)) {
        if ((remaining -= key.length) < 0 || !bounded(item[key], depth + 1)) return false;
      }
    }
    return true;
  }
  return isRecord(value) && bounded(value, 0);
}

export function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

export function isArgument(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !/[\r\n\0]/.test(value);
}

export function isRepositoryPath(value: unknown): value is string {
  return typeof value === 'string' && !isAbsolute(value) && !/^[a-z]:/i.test(value)
    && (process.platform !== 'win32' || !/:|[. ](?:\/|$)/.test(value)) && !/[\\\0]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}
