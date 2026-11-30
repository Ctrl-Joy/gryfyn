// Serves the web UI (apps/web, built to apps/web/dist) from GRYFYN itself, so one NAV service hosts both: the app at
// /, and the public landing page at /landing/. Anything that is not /api/* is a file of the build, a folder's
// index.html, or the app's index.html for its client-side routes. Pages load nothing from other origins except the
// landing page's hero video, and cannot be framed; the API token lives in the browser, never in a page.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

export const DEFAULT_WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

/** The only third-party origin a page may load from: the landing page's hero video. */
export const MEDIA_ORIGINS = ['https://d8j0ntlcm91z4.cloudfront.net'];

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

/** Content-Security-Policy for a page: inline scripts are allowed only by their exact hash. */
export function cspFor(html: string): string {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  return [
    "default-src 'self'", `script-src 'self'${hashes.length ? ' ' + hashes.join(' ') : ''}`, "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:", "font-src 'self'", `media-src 'self' ${MEDIA_ORIGINS.join(' ')}`, "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
  ].join('; ');
}

/** Registers the UI routes when a build exists. Returns whether it did. */
export function registerWeb(app: FastifyInstance, dir = DEFAULT_WEB_DIR): boolean {
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, 'index.html'))) return false;
  const info = async (f: string) => stat(f).catch(() => null);
  const policies = new Map<string, string>();
  app.get('/*', async (req, reply) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname.startsWith('/api/')) return reply.code(404).send({ error: { code: 'not_found', message: 'route not found' } });
    let rel: string;
    try { rel = path.posix.normalize(decodeURIComponent(pathname)).replace(/^\/+/, ''); } catch { rel = ''; }
    let file = path.join(root, rel);
    const inside = file === root || file.startsWith(root + path.sep);
    let st = inside ? await info(file) : null;
    if (st?.isDirectory() && rel) {
      // A folder with its own page (the landing page): serve it with a trailing slash so relative URLs resolve.
      if (!pathname.endsWith('/') && await info(path.join(file, 'index.html'))) return reply.redirect(`${pathname}/`, 301);
      file = path.join(file, 'index.html');
      st = await info(file);
    }
    if (!st?.isFile()) file = path.join(root, 'index.html');
    const body = await readFile(file);
    reply.header('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (file.endsWith('.html')) {
      let csp = policies.get(file);
      if (!csp) { csp = cspFor(body.toString('utf8')); policies.set(file, csp); }
      reply.header('content-security-policy', csp);
      reply.header('cache-control', 'no-cache');
      reply.header('x-frame-options', 'DENY');
    } else if (rel.startsWith('assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable');
    return reply.send(body);
  });
  return true;
}
