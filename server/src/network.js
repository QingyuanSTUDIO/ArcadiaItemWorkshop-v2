import net from 'node:net';

function normalizeIp(value) {
  if (typeof value !== 'string') return '';
  let ip = value.trim();
  if (ip.includes('%') || !net.isIP(ip)) return '';
  if (ip.includes(':')) {
    // Canonicalize IPv6, including IPv4-mapped addresses, before storing or comparing.
    ip = new net.SocketAddress({ address: ip, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/, '');
  }
  return ip === '0.0.0.0' || ip === '::' ? '' : ip;
}

function isLoopback(ip) {
  return ip === '::1' || ip.startsWith('127.');
}

export function bannableIp(value) {
  const ip = normalizeIp(value);
  return isLoopback(ip) ? '' : ip;
}

function forwardedAddress(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  const port = value.match(/^(?:\[([0-9a-f:.]+)\]|(\d+(?:\.\d+){3})):(\d{1,5})$/i);
  return bannableIp(port && Number(port[3]) <= 65535 ? port[1] || port[2] : value);
}

function forwardedIp(headers) {
  // Nginx must overwrite X-Real-IP. Never walk past its own rightmost XFF hop.
  const real = forwardedAddress(headers['x-real-ip']);
  if (real) return real;
  const chain = headers['x-forwarded-for'];
  return typeof chain === 'string' ? forwardedAddress(chain.slice(chain.lastIndexOf(',') + 1)) : '';
}

function urlOrigin(value) {
  try { return new URL(value).origin; }
  catch { return ''; }
}

export function requestNetwork(req, { allowedOrigins, trustProxy }) {
  const { headers, socket } = req;
  const peer = normalizeIp(socket.remoteAddress);
  const proxy = trustProxy && isLoopback(peer);
  const address = (proxy && forwardedIp(headers)) || peer;
  const { origin, host, referer } = headers;
  const source = origin ?? (referer ? urlOrigin(referer) : undefined);
  const proto = proxy && headers['x-forwarded-proto'];
  // A local TLS terminator may forward only Host. An explicit trusted scheme takes precedence.
  const secure = socket.encrypted || proto === 'https' || (!proto && isLoopback(peer) && source?.startsWith('https://'));
  const sameOrigin = Boolean(source && host && !/[\s,/?#@\\]/.test(host) &&
    source === urlOrigin(`${secure ? 'https' : 'http'}://${host}`));
  const site = headers['sec-fetch-site'];
  const validOrigin = origin === 'null' || (/^https?:\/\//.test(origin) && urlOrigin(origin) === origin);
  return {
    allowed: origin === undefined || sameOrigin || (validOrigin && (!allowedOrigins.size || allowedOrigins.has(origin))),
    allowCookie: (source === undefined || sameOrigin) && (!site || site === 'same-origin' || site === 'none'),
    secure: Boolean(secure),
    address: address || 'unknown',
    clientIp: isLoopback(address) ? '' : address,
    ipStatus: !peer ? 'unknown' : !isLoopback(peer) ? 'direct' : !proxy ? 'proxy-off'
      : isLoopback(address) ? 'missing-header' : 'forwarded',
  };
}
