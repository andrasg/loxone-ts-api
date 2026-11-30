import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveRemoteConnectUrl } from '../dist/Services/AddressResolver.js';
import { fakeNetwork } from './network.mjs';

const mockAnswer = (t, answer) => fakeNetwork(t, { fetch: async () => Promise.resolve(Response.json(answer)) });

void test('Remote Connect relay url is used as-is', async (t) => {
  const network = mockAnswer(t, { url: 'https://2001-db8-1c16-d74a--1.504F94123456.dyndns.loxonecloud.com:37189' });
  const url = await resolveRemoteConnectUrl('50:4F:94:12:34:56', network);
  assert.equal(url.href, 'https://2001-db8-1c16-d74a--1.504f94123456.dyndns.loxonecloud.com:37189/');
  assert.equal(network.fetch.mock.calls[0].arguments[0].href, 'https://connect.loxonecloud.com/getip?snr=504F94123456&json=true');
});

void test('CloudDNS answer resolves to https via the CloudDNS hostname, or to http', async (t) => {
  const base = { Code: 200, IP: '203.0.113.10:80', PortOpen: true };
  let network = mockAnswer(t, { ...base, IPHTTPS: '203.0.113.10:443', PortOpenHTTPS: true });
  assert.equal((await resolveRemoteConnectUrl('504F94123456', network)).href, 'https://203-0-113-10.504f94123456.dyndns.loxonecloud.com/');

  network = mockAnswer(t, { ...base, IPHTTPS: '[2001:db8::1]:4443', PortOpenHTTPS: true });
  assert.equal((await resolveRemoteConnectUrl('504F94123456', network)).href, 'https://2001-db8--1.504f94123456.dyndns.loxonecloud.com:4443/');

  network = mockAnswer(t, { ...base, PortOpenHTTPS: false });
  assert.equal((await resolveRemoteConnectUrl('504F94123456', network)).href, 'http://203.0.113.10/');
});

void test('CloudDNS answer without an open port or with an error code rejects', async (t) => {
  let network = mockAnswer(t, { Code: 200, IP: '203.0.113.10:443', PortOpen: false });
  await assert.rejects(resolveRemoteConnectUrl('504F94123456', network), /CloudDNS reports no open port/);
  network = mockAnswer(t, { Code: 412 });
  await assert.rejects(resolveRemoteConnectUrl('504F94123456', network), /Port not opened \(412\)/);
});
