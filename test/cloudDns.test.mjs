import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { test } from 'node:test';

import { cloudDnsLookup } from '../dist/Utils/CloudDnsLookup.js';
import { buildLocalUrl, ipFromCloudDnsHostname, isLocalUrl } from '../dist/Utils/LocalAddress.js';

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

void test('isLocalUrl treats public IP addresses as remote', () => {
  for (const url of [
    'http://192.168.1.47',
    'http://10.0.0.2:8080',
    'http://[fd00::1]',
    'http://127.0.0.1',
    'http://miniserver',
    'https://192-168-1-47.504F94123456.dyndns.loxonecloud.com',
  ]) {
    assert.equal(isLocalUrl(new URL(url)), true, url);
  }
  for (const url of ['http://203.0.113.10', 'http://[2001:db8::1]', 'https://2001-db8-1c16-d74a--1.504F94123456.dyndns.loxonecloud.com:37189']) {
    assert.equal(isLocalUrl(new URL(url)), false, url);
  }
});

void test('buildLocalUrl uses the CloudDNS hostname for https', () => {
  assert.equal(buildLocalUrl('192.168.1.47', false)?.href, 'http://192.168.1.47/');
  assert.equal(buildLocalUrl('192.168.1.47:8080', false, '504F94123456')?.href, 'http://192.168.1.47:8080/');
  assert.equal(buildLocalUrl('192.168.1.47', true, '50:4F:94:12:34:56')?.href, 'https://192-168-1-47.504f94123456.dyndns.loxonecloud.com/');
  assert.equal(buildLocalUrl('192.168.1.47:8443', true, '504F94123456')?.href, 'https://192-168-1-47.504f94123456.dyndns.loxonecloud.com:8443/');
  assert.equal(buildLocalUrl('[fd00::1]', true, '504F94123456')?.href, 'https://fd00--1.504f94123456.dyndns.loxonecloud.com/');
  assert.equal(buildLocalUrl('miniserver', true, '504F94123456')?.href, 'https://miniserver/');
  assert.equal(buildLocalUrl('bad host', true), undefined);
});
