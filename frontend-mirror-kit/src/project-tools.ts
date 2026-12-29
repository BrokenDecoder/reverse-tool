// This file also ships as project.mjs in the generated project. Keep it independent of the kit.
import { once } from 'node:events';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { build } from 'esbuild';

export async function buildApp(dir: string, nodePaths: string[] = []) {
  const dist = join(dir, 'dist');
  await mkdir(dist, { recursive: true });
  await cp(join(dir, 'public'), dist, { recursive: true });
  await cp(join(dir, 'src/styles'), join(dist, 'styles'), { recursive: true });
  await build({ absWorkingDir: dir, entryPoints: ['src/main.tsx'], bundle: true, jsx: 'automatic',
    minify: true, outfile: 'dist/app.js', nodePaths, define: { 'process.env.NODE_ENV': '"production"' } });
}

const types: Record<string, string> = {
  '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

export async function preview(dir: string, port = 0) {
  const dist = join(dir, 'dist');
  const routes: string[] = JSON.parse(await readFile(join(dist, 'routes.json'), 'utf8'));
  const frames = new Set<string>(JSON.parse(await readFile(join(dist, 'frames.json'), 'utf8')));
  const passive = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-src 'self'";
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', `${passive}; script-src 'self'; frame-ancestors 'none'`);
    try {
      const { pathname, search } = new URL(req.url ?? '/', 'http://localhost');
      // Frame documents start empty. Only the parent app supplies their JSX.
      if (req.headers['sec-fetch-dest'] === 'iframe' && frames.has(pathname + search)) {
        res.setHeader('Content-Security-Policy', `${passive}; sandbox allow-same-origin; frame-ancestors 'self'`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><body></body>');
        return;
      }
      if (pathname === '/app.js' || /^\/(styles\/page\d+\.css|assets\/[a-f0-9]{64}\.[a-z0-9]+)$/.test(pathname)) {
        const type = types[extname(pathname)];
        if (type) {
          if (type === 'image/svg+xml') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
          const bytes = await readFile(join(dist, pathname));
          res.writeHead(200, { 'Content-Type': type }).end(bytes);
          return;
        }
      } else if (routes.includes(pathname + search) || pathname === '/') {
        const html = await readFile(join(dist, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
        return;
      }
    } catch { /* Unknown and missing resources both return 404. */ }
    res.writeHead(404).end();
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No preview port');
  return { url: `http://127.0.0.1:${address.port}`, close: async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  } };
}
