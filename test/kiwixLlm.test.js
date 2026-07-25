const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { askKiwix, isEnabled, fallbackFromAskEnabled } = require('../plugin/kiwixLlm');

function enabledSettings(overrides = {}) {
  return {
    kiwix_llm: {
      enabled: true,
      url: 'http://192.168.8.156:8000',
      fallback_from_ask: false,
      ...overrides,
    },
  };
}

describe('kiwixLlm client', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('requires enabled + url', () => {
    assert.equal(isEnabled({}), false);
    assert.equal(isEnabled({ kiwix_llm: { enabled: true, url: '' } }), false);
    assert.equal(isEnabled(enabledSettings()), true);
    assert.equal(fallbackFromAskEnabled(enabledSettings()), false);
    assert.equal(fallbackFromAskEnabled(enabledSettings({ fallback_from_ask: true })), true);
  });

  it('submits a prompt and polls until ready', async () => {
    const calls = [];
    let polls = 0;
    global.fetch = async (url, options) => {
      calls.push({ url: String(url), method: options && options.method });
      if (String(url).endsWith('/ask') && options && options.method === 'POST') {
        return {
          status: 202,
          ok: true,
          json: async () => ({ request_id: 'req-1', status: 'pending' }),
        };
      }
      polls += 1;
      if (polls < 2) {
        return {
          status: 200,
          ok: true,
          json: async () => ({ request_id: 'req-1', status: 'pending' }),
        };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ request_id: 'req-1', status: 'ready', result: 'Paris' }),
      };
    };

    const answer = await askKiwix(
      'Capital of France?',
      enabledSettings(),
      { debug: () => {} },
      { pollIntervalMs: 1, pollTimeoutMs: 1000 },
    );
    assert.equal(answer, 'Paris');
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/ask$/);
    assert.ok(calls.some((c) => c.url.includes('/ask/req-1')));
  });

  it('throws when the server returns an error status', async () => {
    global.fetch = async (url, options) => {
      if (options && options.method === 'POST') {
        return {
          status: 202,
          ok: true,
          json: async () => ({ request_id: 'req-2', status: 'pending' }),
        };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ request_id: 'req-2', status: 'error', error: 'no zim' }),
      };
    };

    await assert.rejects(
      () => askKiwix('hello', enabledSettings(), null, { pollIntervalMs: 1, pollTimeoutMs: 500 }),
      /no zim/,
    );
  });

  it('times out while pending', async () => {
    global.fetch = async (url, options) => {
      if (options && options.method === 'POST') {
        return {
          status: 202,
          ok: true,
          json: async () => ({ request_id: 'req-3', status: 'pending' }),
        };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ request_id: 'req-3', status: 'pending' }),
      };
    };

    await assert.rejects(
      () => askKiwix('hello', enabledSettings(), null, { pollIntervalMs: 5, pollTimeoutMs: 20 }),
      /timed out/i,
    );
  });
});
