import { AtriumError } from './errors.js';

/**
 * One path segment for an id. Empty ids, `.` and `..` are refused: they survive URL escaping and
 * the URL parser would rewrite the path (`/agents/..` becomes `/public/v1/`).
 */
export function seg(id: string): string {
  if (typeof id !== 'string' || id === '' || id === '.' || id === '..')
    throw new AtriumError('An id in the request path is empty or not a valid id.');
  return encodeURIComponent(id);
}
