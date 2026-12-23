import { isAbsolute } from 'node:path';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

export function isArgument(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !value.includes('\0');
}

export function isRepositoryPath(value: unknown): value is string {
  return typeof value === 'string' && !isAbsolute(value) && !/[\\\0]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}
