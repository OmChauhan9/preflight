import { isAbsolute, relative, sep } from 'node:path';

export const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
export const URL_SCHEME_RE =
  /^(?:[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/|[/\\])|git\+|(?:file|data|javascript|vbscript|blob|node|npm|jsr|bun|deno|github|gitlab|bitbucket):)/i;

export function hasPathTraversal(value: string): boolean {
  if (value === '..') {
    return true;
  }
  const segments = value.split(/[/\\:,=\s;]/);
  return segments.includes('..');
}

export function isAbsoluteOrHomePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    value.startsWith('~') ||
    WINDOWS_DRIVE_RE.test(value)
  );
}

export function isPathInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(parentDir, targetPath);
  return (
    rel === '' ||
    (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
  );
}
