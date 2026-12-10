import { handleRequest } from '../src/server.mjs';

export default async function handler(req, res) {
  const parsed = new URL(req.url, 'http://localhost');
  const rewritten = parsed.searchParams.get('__path');
  if (rewritten != null) {
    parsed.searchParams.delete('__path');
    const qs = parsed.searchParams.toString();
    req.url = `/api/${rewritten}${qs ? `?${qs}` : ''}`;
  }
  return handleRequest(req, res);
}
