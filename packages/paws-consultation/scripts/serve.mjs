import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const port = Number(process.env.PORT || 4177);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json' };
const server = createServer((request, response) => {
  const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  const requested = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!requested.startsWith(`${root}${path.sep}`)) { response.writeHead(403).end('Forbidden'); return; }
  try {
    if (!statSync(requested).isFile()) throw new Error('not a file');
    response.setHeader('Content-Type', mime[path.extname(requested)] || 'application/octet-stream');
    response.setHeader('Cache-Control', 'no-store');
    createReadStream(requested).pipe(response);
  } catch {
    response.writeHead(404).end('Not found');
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Paws consultation POC: http://127.0.0.1:${port}`));
