import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { test } from 'node:test';

import { cloudDnsLookup, ipFromCloudDnsHostname } from '../dist/Utils/CloudDnsLookup.js';

const lookupResult = async (lookup, options) =>
  new Promise((resolve, reject) => {
    lookup('ignored', options, (error, address, family) => {
      if (error) reject(error);
      else resolve({ address, family });
    });
  });

void test('ipFromCloudDnsHostname extracts IPv4 and IPv6 addresses', () => {
  assert.equal(ipFromCloudDnsHostname('192-168-1-47.504f94123456.dyndns.loxonecloud.com'), '192.168.1.47');
  assert.equal(ipFromCloudDnsHostname('2001-db8-1c16-d74a--1.504f94123456.dyndns.loxonecloud.com'), '2001:db8:1c16:d74a::1');
  assert.equal(ipFromCloudDnsHostname('miniserver.504f94123456.dyndns.loxonecloud.com'), undefined);
});

void test('cloudDnsLookup connects to the encoded address when the hostname does not resolve', async (t) => {
  t.mock.method(dns, 'lookup', async () => Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })));
  const lookup = await cloudDnsLookup(new URL('https://192-168-1-47.504F94123456.dyndns.loxonecloud.com:443/'));
  assert.ok(lookup);
  assert.deepEqual(await lookupResult(lookup, {}), { address: '192.168.1.47', family: 4 });
  assert.deepEqual(await lookupResult(lookup, { all: true }), { address: [{ address: '192.168.1.47', family: 4 }], family: undefined });
  const ipv6Lookup = await cloudDnsLookup(new URL('https://fd00-c0ff-ee-20--8.504F94123456.dyndns.loxonecloud.com/'));
  assert.deepEqual(await lookupResult(ipv6Lookup, {}), { address: 'fd00:c0ff:ee:20::8', family: 6 });
});

void test('cloudDnsLookup does not override public or link-local addresses', async (t) => {
  t.mock.method(dns, 'lookup', async () => Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })));
  assert.equal(await cloudDnsLookup(new URL('https://2001-db8-1c16-d74a--1.504F94123456.dyndns.loxonecloud.com:37189/')), undefined);
  assert.equal(await cloudDnsLookup(new URL('https://203-0-113-10.504F94123456.dyndns.loxonecloud.com/')), undefined);
  assert.equal(await cloudDnsLookup(new URL('https://fe80--1.504F94123456.dyndns.loxonecloud.com/')), undefined);
});

void test('cloudDnsLookup keeps regular DNS when it is not needed', async (t) => {
  const dnsLookup = t.mock.method(dns, 'lookup', async () => Promise.resolve({ address: '192.168.1.47', family: 4 }));
  assert.equal(await cloudDnsLookup(new URL('https://192-168-1-47.504F94123456.dyndns.loxonecloud.com:443/')), undefined);
  assert.equal(await cloudDnsLookup(new URL('http://192-168-1-47.504F94123456.dyndns.loxonecloud.com/')), undefined);
  assert.equal(await cloudDnsLookup(new URL('https://miniserver.example.com/')), undefined);
  assert.equal(dnsLookup.mock.callCount(), 1);
});
