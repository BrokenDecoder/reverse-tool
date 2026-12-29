import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { navigateAndSettle } from '../src/navigation.ts';

it('records unfinished initial requests without repeating navigation', async () => {
  let navigations = 0;
  let streams = 0;
  const server = createServer((req, res) => {
    if (req.url === '/slow') {
      streams++;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('Waiting');
      return;
    }
    if (req.url === '/') {
      navigations++;
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<script>fetch("/slow")</script><h1>Ready</h1>');
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const { response, pendingCount } = await navigateAndSettle(page, `http://127.0.0.1:${address.port}/`, 15_000);
      assert.equal(response?.status(), 200);
      assert.equal(pendingCount, 1);
      assert.equal(navigations, 1);
      assert.equal(streams, 1);
    } finally { await browser.close(); }
  } finally {
    const closed = once(server, 'close');
    server.close(); server.closeAllConnections();
    await closed;
  }
});
