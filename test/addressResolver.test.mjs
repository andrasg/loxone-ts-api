import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveRemoteConnectUrl } from '../dist/Services/AddressResolver.js';

const mockAnswer = (t, answer) => t.mock.method(globalThis, 'fetch', async () => Promise.resolve(Response.json(answer)));

void test('Remote Connect relay url is used as-is', async (t) => {
  const fetch = mockAnswer(t, { url: 'https://2001-db8-1c16-d74a--1.504F94123456.dyndns.loxonecloud.com:37189' });
  const url = await resolveRemoteConnectUrl('50:4F:94:12:34:56');
  assert.equal(url.href, 'https://2001-db8-1c16-d74a--1.504f94123456.dyndns.loxonecloud.com:37189/');
  assert.equal(fetch.mock.calls[0].arguments[0].href, 'https://connect.loxonecloud.com/getip?snr=504F94123456&json=true');
});

void test('CloudDNS answer resolves to https via the CloudDNS hostname, or to http', async (t) => {
  const base = { Code: 200, IP: '203.0.113.10:80', PortOpen: true };
  mockAnswer(t, { ...base, IPHTTPS: '203.0.113.10:443', PortOpenHTTPS: true });
  assert.equal((await resolveRemoteConnectUrl('504F94123456')).href, 'https://203-0-113-10.504f94123456.dyndns.loxonecloud.com/');

  mockAnswer(t, { ...base, IPHTTPS: '[2001:db8::1]:4443', PortOpenHTTPS: true });
  assert.equal((await resolveRemoteConnectUrl('504F94123456')).href, 'https://2001-db8--1.504f94123456.dyndns.loxonecloud.com:4443/');

  mockAnswer(t, { ...base, PortOpenHTTPS: false });
  assert.equal((await resolveRemoteConnectUrl('504F94123456')).href, 'http://203.0.113.10/');
});

void test('CloudDNS answer without an open port or with an error code rejects', async (t) => {
  mockAnswer(t, { Code: 200, IP: '203.0.113.10:443', PortOpen: false });
  await assert.rejects(resolveRemoteConnectUrl('504F94123456'), /CloudDNS reports no open port/);
  mockAnswer(t, { Code: 412 });
  await assert.rejects(resolveRemoteConnectUrl('504F94123456'), /Port not opened \(412\)/);
});
