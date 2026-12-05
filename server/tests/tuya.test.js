'use strict';
// Tuya request signing, checked against the worked examples in Tuya's
// documentation ("Sign Requests for Cloud Authorization", new signature).
const test = require('node:test');
const assert = require('node:assert');
const { sign, stringToSign, canonicalUrl, REGIONS } = require('../tuya');

const base = {
  clientId: '1KAD46OrT9HafiKdsXeg',
  secret: '4OHBOnWOqaEC1mWXOpVL3yV50s0qGSRC',
  t: '1588925778000',
  nonce: '5138cc3a9033d69856923fd07b491173',
  method: 'GET',
  signedHeaders: [['area_id', '29a33e8796834b1efa6'], ['call_id', '8afdb70ab2ed11eb85290242ac130003']],
};

test('token API sign matches Tuya example', () => {
  assert.strictEqual(sign({ ...base, pathWithQuery: '/v1.0/token?grant_type=1' }),
    '9E48A3E93B302EEECC803C7241985D0A34EB944F40FB573C7B5C2A82158AF13E');
});

test('business API sign matches Tuya example', () => {
  assert.strictEqual(sign({ ...base, accessToken: '3f4eda2bdec17232f67c0b188af3eec1', pathWithQuery: '/v2.0/apps/schema/users?page_no=1&page_size=50' }),
    'AE4481C692AA80B25F3A7E12C3A5FD9BBF6251539DD78E565A1A72A508A88784');
});

test('query is sorted by key', () => {
  assert.strictEqual(canonicalUrl('/x?start_time=1&event_types=1&end_time=2'), '/x?end_time=2&event_types=1&start_time=1');
});

test('no signed headers gives an empty line before the URL', () => {
  assert.strictEqual(stringToSign('get', '/v1.0/token?grant_type=1', ''),
    'GET\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n\n/v1.0/token?grant_type=1');
});

test('all seven Tuya data centres, Singapore included', () => {
  assert.strictEqual(Object.keys(REGIONS).length, 7);
  assert.strictEqual(REGIONS.sg.host, 'https://openapi-sg.iotbing.com');
});
