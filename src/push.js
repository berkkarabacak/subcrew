import dns from 'node:dns/promises';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { getSetting, setSetting } from './settings.js';
import { webOrigin } from './webAddress.js';

function vapid() {
  if (!getSetting('vapid_key')) setSetting('vapid_key', JSON.stringify(generateVAPIDKeys()));
  try {
    const { publicKey, privateKey } = JSON.parse(getSetting('vapid_key'));
    if (/^[\w-]{87}$/.test(publicKey) && /^[\w-]{43}$/.test(privateKey)) return { publicKey, privateKey };
  } catch {
    // JSON parser errors can quote the signing file.
  }
  throw new Error('The Web Push signing key could not be read.');
}

export const pushPublicKey = () => vapid().publicKey;

// Resolve again on each send. Reject mixed public/private answers and pin the
// connection to those addresses, keeping the original name for TLS and Host.
export async function pushTarget(endpoint, resolve = dns.lookup) {
  const url = typeof endpoint === 'string' && endpoint.length <= 4096 && URL.parse(endpoint);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !url.hostname.includes('.') || url.hostname.endsWith('.local') || ipaddr.isValid(url.hostname)) {
    throw new Error('Invalid push address.');
  }
  const addresses = await resolve(url.hostname, { all: true });
  if (!addresses.length || !addresses.every(({ address }) => {
    const ip = ipaddr.parse(address);
    return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
  })) throw new Error('Invalid push address.');
  return { url, lookup: (_name, options, done) => options.all ? done(null, addresses)
    : done(null, addresses[0].address, addresses[0].family) };
}

function request(subscription, payload) {
  return generateRequestDetails(subscription, JSON.stringify(payload), {
    TTL: 3600, vapidDetails: { ...vapid(), subject: webOrigin() || 'mailto:alerts@subcrew.invalid' },
  });
}

export async function checkSubscription(input) {
  const { endpoint, keys } = input ?? {};
  if (typeof keys?.p256dh !== 'string' || !/^[\w-]{87}$/.test(keys.p256dh) ||
      typeof keys.auth !== 'string' || !/^[\w-]{22}$/.test(keys.auth)) throw new Error('Invalid device.');
  const subscription = { endpoint: (await pushTarget(endpoint)).url.href, keys: { auth: keys.auth, p256dh: keys.p256dh } };
  request(subscription, {}); // Check the public key before saving anything.
  return subscription;
}

export async function sendPush(subscription, payload) {
  const { url, lookup } = await pushTarget(subscription.endpoint);
  const { method, headers, body } = request(subscription, payload);
  // No redirects, proxies, pooled sockets or unbounded response bodies.
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, lookup, agent: false, signal: AbortSignal.timeout(12000) }, res => {
      resolve(res.statusCode);
      res.destroy();
    });
    req.on('error', reject);
    req.end(body);
  });
}
