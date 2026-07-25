const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const askLocal = require('../plugin/commands/askLocal');

function fakeDevice() {
  const sent = [];
  return {
    sent,
    sendText: (text, destination, wantAck, channel) => {
      sent.push({
        text, destination, wantAck, channel,
      });
      return Promise.resolve();
    },
  };
}

function kiwixSettings(overrides = {}) {
  return {
    kiwix_llm: {
      enabled: true,
      url: 'http://192.168.8.156:8000',
      ...overrides,
    },
  };
}

function mockKiwixReady(answer) {
  return async (url, options) => {
    if (options && options.method === 'POST') {
      return {
        status: 202,
        ok: true,
        json: async () => ({ request_id: 'abc', status: 'pending' }),
      };
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({ request_id: 'abc', status: 'ready', result: answer }),
    };
  };
}

const SENDER = 4242;

describe('ask local command', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('accepts "ask local ..." on the channel', () => {
    assert.equal(askLocal.accept({ data: 'ask local capital of france', type: 'broadcast' }), true);
    assert.equal(askLocal.accept({ data: 'Ask Local what is photosynthesis', type: 'broadcast' }), true);
  });

  it('rejects plain ask and DMs', () => {
    assert.equal(askLocal.accept({ data: 'ask capital of france', type: 'broadcast' }), false);
    assert.equal(askLocal.accept({ data: 'ask local hello', type: 'direct' }), false);
  });

  it('reports when not configured', async () => {
    const device = fakeDevice();
    await askLocal.handle(
      { data: 'ask local hello', type: 'broadcast', channel: 1, from: SENDER },
      {},
      device,
      { error: () => {} },
    );
    assert.match(device.sent[0].text, /not configured/i);
  });

  it('returns the offline answer when ready', async () => {
    global.fetch = mockKiwixReady('Paris');
    const device = fakeDevice();
    await askLocal.handle(
      { data: 'ask local capital of france', type: 'broadcast', channel: 1, from: SENDER },
      kiwixSettings(),
      device,
      { debug: () => {}, error: () => {} },
    );
    assert.equal(device.sent.length, 1);
    assert.equal(device.sent[0].text, 'Paris');
    assert.equal(device.sent[0].destination, 'broadcast');
    assert.equal(device.sent[0].channel, 1);
    assert.equal(device.sent[0].wantAck, false);
  });
});
