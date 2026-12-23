import http from 'node:http';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { destination } from './config.js';

function headers(input) {
  const result = { ...input };
  for (const name of [...(result.connection || '').split(','), 'connection', 'proxy-connection', 'proxy-authorization',
    'proxy-authenticate', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade']) delete result[name.trim().toLowerCase()];
  return result;
}

function failure(error) {
  if (['EAI_AGAIN', 'ENOTFOUND', 'ENODATA'].includes(error.code)) return [502, 'Host DNS resolution failed (' + error.code + ')'];
  return [403, 'Network destination denied'];
}

export function proxyServer(check, signal, { dial = net.createConnection, resolveHost = lookup } = {}) {
  const sockets = new Set();
  let generation = 0;
  function track(socket) {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    if (signal.aborted) socket.destroy();
    return socket;
  }
  async function target(url, defaultPort) {
    const d = destination(url.hostname, Number(url.port || defaultPort));
    const current = generation;
    await check(d);
    if (current !== generation) throw new Error('Network policy changed');
    signal.throwIfAborted();
    const { address } = await resolveHost(d.host, { family: 4 });
    if (!net.isIPv4(address)) throw new Error('Expected an IPv4 address');
    await check(d, address);
    signal.throwIfAborted();
    if (current !== generation) throw new Error('Network policy changed');
    return { address, port: d.port };
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'http:' || url.username || url.password || url.hash) throw new Error('Expected an HTTP proxy URL');
      const { address, port } = await target(url, 80);
      if (req.socket.destroyed || req.destroyed || res.destroyed) return;
      const upstream = http.request({ hostname: address, port, path: url.pathname + url.search, method: req.method,
        createConnection: () => track(dial({ host: address, port })), headers: { ...headers(req.headers), host: url.host }, signal }, incoming => {
        res.writeHead(incoming.statusCode, headers(incoming.headers));
        incoming.on('error', () => res.destroy());
        incoming.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.once('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch (error) {
      const [code, message] = failure(error);
      if (!res.destroyed) res.writeHead(code).end(message);
    }
  });
  server.on('connection', track);
  server.on('connect', async (req, client, head) => {
    try {
      if (!/^[a-zA-Z0-9.-]+:[0-9]+$/.test(req.url)) throw new Error('Invalid CONNECT authority');
      const url = new URL('http://' + req.url);
      const { address, port } = await target(url, 80);
      if (client.destroyed) return;
      const upstream = track(dial({ host: address, port }));
      client.once('close', () => upstream.destroy());
      upstream.once('error', () => {
        if (!upstream.bytesWritten && !client.bytesWritten) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        else client.destroy();
      });
      upstream.once('close', () => client.end());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } catch (error) {
      const [code, message] = failure(error);
      if (!client.destroyed) client.end('HTTP/1.1 ' + code + ' ' + message + '\r\nConnection: close\r\n\r\n');
    }
  });
  server.disconnectClients = () => {
    generation++;
    for (const socket of sockets) socket.destroy();
  };
  const stop = () => {
    server.close();
    server.disconnectClients();
  };
  signal.addEventListener('abort', stop, { once: true });
  server.once('close', () => signal.removeEventListener('abort', stop));
  return server;
}

export async function openProxy(check, signal) {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'pi-egress-'));
  const socket = join(dir, 'proxy.sock');
  const server = proxyServer(check, signal);
  try {
    server.listen(socket);
    await once(server, 'listening', { signal });
    signal.throwIfAborted();
    return { socket, disconnect: server.disconnectClients, close: async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    } };
  } catch (error) {
    server.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
