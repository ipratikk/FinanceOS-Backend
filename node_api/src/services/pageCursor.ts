// node_api/src/services/pageCursor.ts
// Opaque keyset cursors and limit checks for list pages (task B-S15).
import { badInput } from './revisionConflict';

export const DEFAULT_PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 1000;

/** Encodes the sort-key parts of the last row on a page. Clients treat the result as opaque. */
export function encodeCursor(parts: string[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

/** Decodes a cursor into exactly `arity` string parts; anything else is BAD_INPUT. */
export function decodeCursor(cursor: string, arity: number): string[] {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw badInput('invalid cursor');
  }
  if (!Array.isArray(parts) || parts.length !== arity || !parts.every((p) => typeof p === 'string')) {
    throw badInput('invalid cursor');
  }
  return parts as string[];
}

/** Parses a cursor timestamp part; a non-date is BAD_INPUT. */
export function cursorDate(value: string): Date {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw badInput('invalid cursor');
  return d;
}

export function pageSize(limit: number | null | undefined): number {
  if (limit == null) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw badInput(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return limit;
}
