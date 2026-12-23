import { BlockList, isIPv4 } from 'node:net';

export const networkModes = ['off', 'whitelist', 'blacklist'];

export function networkMode(value) {
  if (value === 'allowlist' || value === 'proxy') return 'whitelist';
  if (!networkModes.includes(value)) throw new Error('Invalid network mode: ' + value);
  return value;
}

const privateV4 = new BlockList();
for (const [base, bits] of [['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.88.99.0',24],
  ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4]]) privateV4.addSubnet(base, bits);

// Private services require an explicit literal IP:port, even with an empty blacklist.
export function allowsEndpoint(mode, trusted, { host, port }, address = host) {
  if (mode === 'off') return false;
  const listed = trusted.some(item => item.host === host && item.port === port);
  if (isIPv4(address) && privateV4.check(address)) return host === address && listed;
  return listed || mode === 'blacklist';
}

// Check before DNS and again with the numeric address the proxy will dial.
export function proxyPolicy(gate, trusted) {
  return (dest, address) => {
    if (gate.denies(dest) || (address && address !== dest.host && gate.denies({ ...dest, host: address })) ||
        !allowsEndpoint(gate.networkMode, trusted, dest, address)) throw new Error('Network destination denied');
  };
}
