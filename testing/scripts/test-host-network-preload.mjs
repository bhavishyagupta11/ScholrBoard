/**
 * Preload strictly for local disposable test runners when the host network has
 * degraded/NAT64 DNS routes while strict TLS verification identifies healthy IPv4 IPs.
 * Preserves full TLS certificate verification (rejectUnauthorized untouched).
 */
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { createRequire } from 'node:module';

const rawMap = process.env.SCHOLR_TEST_HOST_VERIFIED_DNS;
if (rawMap) {
  let overrides = null;
  try {
    overrides = JSON.parse(rawMap);
  } catch {
    overrides = null;
  }
  if (overrides && typeof overrides === 'object') {
    const require = createRequire(import.meta.url);
    const cjsDns = require('node:dns');
    const origLookup = dns.lookup.bind(dns);
    const origPromisesLookup = dns.promises.lookup.bind(dns.promises);
    const rrIndex = new Map();

    const pickMatches = (hostname, opts = {}) => {
      const key = String(hostname || '').toLowerCase();
      const list = overrides[key];
      if (!Array.isArray(list) || list.length === 0) return null;
      const reqFamily = typeof opts === 'number' ? opts : (opts?.family || 0);
      const filtered = reqFamily ? list.filter((entry) => entry.family === reqFamily) : list;
      if (filtered.length === 0) return null;
      return filtered.map((entry) => ({ address: entry.address, family: entry.family }));
    };

    const nextSingle = (hostname, matches) => {
      const idx = rrIndex.get(hostname) || 0;
      rrIndex.set(hostname, (idx + 1) % matches.length);
      return matches[idx];
    };

    const patchedLookup = (hostname, options, callback) => {
      let opts = options;
      let cb = callback;
      if (typeof options === 'function') {
        cb = options;
        opts = {};
      }
      const matches = pickMatches(hostname, opts);
      if (!matches) return origLookup(hostname, opts, cb);

      const returnAll = typeof opts === 'object' && Boolean(opts?.all);
      if (returnAll) {
        queueMicrotask(() => cb(null, matches));
      } else {
        const picked = nextSingle(hostname, matches);
        queueMicrotask(() => cb(null, picked.address, picked.family));
      }
    };

    const patchedPromisesLookup = async (hostname, options = {}) => {
      const matches = pickMatches(hostname, options);
      if (!matches) return origPromisesLookup(hostname, options);
      const returnAll = typeof options === 'object' && Boolean(options?.all);
      if (returnAll) return matches;
      return nextSingle(hostname, matches);
    };

    dns.lookup = patchedLookup;
    cjsDns.lookup = patchedLookup;
    dns.promises.lookup = patchedPromisesLookup;
    dnsPromises.lookup = patchedPromisesLookup;
    cjsDns.promises.lookup = patchedPromisesLookup;
  }
}
