// Serves the web UI (apps/web, built to apps/web/dist) from GRYFYN itself, so one NAV service hosts both. Anything
// that is not /api/* is a file of the build, or index.html for the app's client-side routes. The page loads nothing
// from other origins and cannot be framed; the API token lives in the browser, never in the page's HTML.
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

export const DEFAULT_WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json', '.map': 'application/json',
};
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:", "font-src 'self'",
  "connect-src 'self' ws: wss:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

/** Registers the UI routes when a build exists. Returns whether it did. */
export function registerWeb(app: FastifyInstance, dir = DEFAULT_WEB_DIR): boolean {
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, 'index.html'))) return false;
  const isFile = async (f: string) => (await stat(f).catch(() => null))?.isFile() ?? false;
  app.get('/*', async (req, reply) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname.startsWith('/api/')) return reply.code(404).send({ error: { code: 'not_found', message: 'route not found' } });
    let rel: string;
    try { rel = path.posix.normalize(decodeURIComponent(pathname)).replace(/^\/+/, ''); } catch { rel = ''; }
    let file = path.join(root, rel);
    const asset = file.startsWith(root + path.sep) && await isFile(file);
    if (!asset) file = path.join(root, 'index.html');
    reply.header('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (file.endsWith('.html')) { reply.header('content-security-policy', CSP); reply.header('cache-control', 'no-cache'); reply.header('x-frame-options', 'DENY'); }
    else if (rel.startsWith('assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable');
    return reply.send(await readFile(file));
  });
  return true;
}
