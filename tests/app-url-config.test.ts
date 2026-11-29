import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRepositoryConfig } from '../src/model-boundary/documentation.js';
import { guideText } from '../src/guide.js';

test('unit:app-url-config — parseRepositoryConfig accepts app.url with or without app.healthUrl and refuses unknown keys or bad URLs', () => {
  const urlOnly = parseRepositoryConfig(JSON.stringify({ app: { url: 'https://cortexbrain.up.railway.app' } }));
  assert.equal(urlOnly.app?.url, 'https://cortexbrain.up.railway.app');
  assert.equal(urlOnly.app?.healthUrl, undefined);

  const httpUrl = parseRepositoryConfig(JSON.stringify({ app: { url: 'http://app.tail1234.ts.net:8080/' } }));
  assert.equal(httpUrl.app?.url, 'http://app.tail1234.ts.net:8080/');

  const both = parseRepositoryConfig(JSON.stringify({
    app: {
      url: 'https://cortexbrain.up.railway.app',
      healthUrl: 'https://cortexbrain.up.railway.app/version',
    },
  }));
  assert.equal(both.app?.url, 'https://cortexbrain.up.railway.app');
  assert.equal(both.app?.healthUrl, 'https://cortexbrain.up.railway.app/version');

  const healthOnly = parseRepositoryConfig(JSON.stringify({
    app: { healthUrl: 'https://cortexbrain.up.railway.app/version' },
  }));
  assert.equal(healthOnly.app?.healthUrl, 'https://cortexbrain.up.railway.app/version');
  assert.equal(healthOnly.app?.url, undefined);

  assert.throws(
    () => parseRepositoryConfig(JSON.stringify({ app: { url: 'https://cortexbrain.up.railway.app', unknownKey: true } })),
    'unknown app keys are refused',
  );

  assert.throws(
    () => parseRepositoryConfig(JSON.stringify({ app: { url: 'ftp://cortexbrain.up.railway.app' } })),
    'non-http/https app.url is refused',
  );

  assert.throws(
    () => parseRepositoryConfig(JSON.stringify({ app: { url: 'javascript:alert(1)' } })),
    'javascript: app.url is refused',
  );

  const tooLong = `https://example.com/${'a'.repeat(500)}`;
  assert.ok(tooLong.length > 500);
  assert.throws(
    () => parseRepositoryConfig(JSON.stringify({ app: { url: tooLong } })),
    'app.url over 500 characters is refused',
  );
});

test('unit:app-url-config — guide setup names app.url in one line', () => {
  const setup = guideText('setup');
  const lines = setup.split('\n').filter(line => line.includes('app.url'));
  assert.equal(lines.length, 1, 'guide setup names app.url in one line');
});
