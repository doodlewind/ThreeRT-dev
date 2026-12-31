import assert from 'node:assert/strict';
import test from 'node:test';
import {installFiles, type Connections} from '../runtime/files.ts';

/** A page at `address`, in a library with connections of its own or without. */
function page(address: string, features?: string[]) {
  Object.assign(globalThis, {location: new URL(address)});
  const shell: any[] = [], network: unknown[][] = [], events: unknown[][] = [];
  const net: Connections = {
    ...(features && {features}),
    fetch: (...args) => void network.push(['fetch', ...args]),
    fetchAbort: (...args) => void network.push(['abort', ...args]),
    wsOpen: (...args) => void network.push(['socket', ...args]),
    dispatch: (...args) => void events.push(args)
  };
  installFiles(net, message => shell.push(message));
  return {net, shell, network, events};
}

test('a game of its own gets its files from the app and everything else from the network', () => {
  const {net, shell, network} = page('https://app.threert.local/index.html', ['fetch', 'websocket']);
  net.fetch(1, 'GET', 'https://app.threert.local/a/b.glb', [], null, 0);
  assert.deepEqual(shell, [{type: 'fetch', id: 1, method: 'GET', url: 'https://app.threert.local/a/b.glb'}]);
  assert.deepEqual(network, []);
  // The method, the headers, the body and the kind of redirect go along. Another port is another server.
  const body = new Uint8Array([1, 2]);
  net.fetch(2, 'POST', 'https://scores.test/add', ['content-type', 'text/plain'], body, 1);
  net.fetch(3, 'GET', 'https://app.threert.local:8443/a/b.glb', [], null, 0);
  net.wsOpen(4, 'wss://rooms.test/', ['v1'], 'https://app.threert.local', 'en');
  assert.deepEqual(network, [
    ['fetch', 2, 'POST', 'https://scores.test/add', ['content-type', 'text/plain'], body, 1],
    ['fetch', 3, 'GET', 'https://app.threert.local:8443/a/b.glb', [], null, 0],
    ['socket', 4, 'wss://rooms.test/', ['v1'], 'https://app.threert.local', 'en']
  ]);
  assert.equal(shell.length, 1);
  // Whoever has the request takes it back.
  net.fetchAbort(1);
  assert.deepEqual([shell.at(-1), network.at(-1)], [{type: 'abort', id: 1}, ['abort', 1]]);
});

test('in the library the shell answers every request, and there are no sockets', async () => {
  const {net, shell, network, events} = page('https://games.test/one/index.html');
  net.fetch(1, 'GET', 'https://games.test/one/a.glb', [], null, 0);
  net.fetch(2, 'GET', 'https://scores.test/', [], null, 0);
  net.fetchAbort(2);
  assert.deepEqual(shell.map(m => [m.type, m.id]), [['fetch', 1], ['fetch', 2], ['abort', 2]]);
  net.wsOpen(3, 'wss://rooms.test/');
  assert.equal(events.length, 0);
  await Promise.resolve();
  assert.deepEqual(events[0].slice(0, 3), [13, 3, 1006]);
  assert.deepEqual(network, []);
});
