import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';

test('remote settings accept only HTTPS origins and can be cleared', async t => {
  const { json } = await fixture(t, () => ({ workerEnabled: false }));
  const defaults = await json('/api/settings');
  assert.deepEqual([defaults.data.board_address, defaults.data.other_address, defaults.data.tailscale_login], ['', '', '']);

  for (const address of ['http://board.example.com', 'https://board.example.com/path', 'https://board.example.com/?', 'https://board.example.com#', 'https://user:pass@board.example.com']) {
    const rejected = await json('/api/settings', 'PUT', { board_address: address });
    assert.equal(rejected.status, 400, address);
    assert.match(rejected.data.error, /HTTPS address with just a host and optional port/);
  }
  assert.equal((await json('/api/settings', 'PUT', { other_address: 'https://board.example.com/path' })).status, 400);
  const saved = await json('/api/settings', 'PUT', { board_address: 'https://Board.Example.com:443', other_address: 'https://mac.example.ts.net:8443' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.board_address, 'https://board.example.com');
  assert.equal(saved.data.other_address, 'https://mac.example.ts.net:8443');
  const cleared = await json('/api/settings', 'PUT', { board_address: '', other_address: '' });
  assert.deepEqual([cleared.data.board_address, cleared.data.other_address], ['', '']);
});

test('Tailscale access checks the socket, login, Host and Origin while preserving local access', async t => {
  const { base, fetch, json, server, port, store } = await fixture(t, () => ({ workerEnabled: false }));
  let peer = '127.0.0.1';
  server.prependListener('request', req => {
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: peer });
    // The in-memory socket used when the sandbox forbids listen() has no local port.
    if (req.socket.localPort === undefined) Object.defineProperty(req.socket, 'localPort', { value: port });
  });
  const board = 'https://board.example.com';
  const tailnet = 'https://mac.example.ts.net:8443';
  const verified = { 'Tailscale-User-Login': 'OWNER@example.com' };
  const request = (headers: Record<string, string> = {}, method = 'GET', path = '/') => fetch(base + path, { headers, method });
  const forbidden = async (response: Response) => {
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Forbidden.' });
  };

  assert.equal((await request()).status, 200);
  assert.equal((await request({ Host: 'board.example.com' })).status, 403);
  await forbidden(await request({ Host: 'board.example.com', ...verified }));
  assert.equal((await json('/api/settings', 'PUT', { board_address: board, other_address: tailnet, tailscale_login: 'owner@example.com' })).status, 200);

  assert.equal((await request({ Origin: base })).status, 200);
  assert.equal((await request({ Host: new URL(tailnet).host })).status, 403);
  assert.equal((await request({ Origin: tailnet })).status, 403);
  await forbidden(await request({ Host: 'board.example.com', 'Tailscale-User-Login': 'someone@example.com' }));
  await forbidden(await request({ Host: 'unrelated.example.com', ...verified }));
  await forbidden(await request({ Host: 'board.example.com', Origin: 'https://unrelated.example.com', ...verified }));
  await forbidden(await request({ Host: 'board.example.com', Origin: 'https://unrelated.example.com', ...verified }, 'POST', '/api/settings'));
  await forbidden(await request({ Host: 'board.example.com', ...verified }, 'PUT', '/api/settings'));
  await forbidden(await request({ Host: 'board.example.com', Origin: base, ...verified }, 'PUT', '/api/settings'));
  assert.equal((await request({ Host: 'board.example.com', ...verified })).status, 200);
  for (const origin of [board, tailnet]) {
    const headers = { Host: new URL(origin).host, Origin: origin, ...verified };
    assert.equal((await request(headers)).status, 200);
    assert.equal((await request(headers, 'PUT', '/api/settings')).status, 200);
  }

  const task = await store.createTask('ibird-react', { title: 'Watch commands', request: 'Check the Terminal command', lane: 'full' });
  await store.transition(task.id, 'start-planning');
  const watch = await request({ Host: 'board.example.com', ...verified }, 'GET', `/api/tasks/${task.id}/watch`);
  assert.equal(watch.status, 200);
  const { command } = await watch.json();
  assert.ok(command.includes(`'http://127.0.0.1:${port}'`));
  assert.ok(!command.includes('board.example.com'));

  peer = '192.0.2.1';
  await forbidden(await request({ Host: 'board.example.com', ...verified, 'X-Forwarded-For': '127.0.0.1' }));
  peer = '::1';
  assert.equal((await request({ Host: 'board.example.com', ...verified })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { tailscale_login: '' })).status, 200);
  assert.equal((await request({ Host: 'board.example.com', 'Tailscale-User-Login': 'someone@example.com' })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { board_address: '' })).status, 200);
  await forbidden(await request({ Host: 'board.example.com', ...verified }));
});
