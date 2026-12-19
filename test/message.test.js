const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const message = require('../plugin/commands/message');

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

function wahaSettings(overrides = {}) {
  return {
    whatsapp: {
      url: 'http://192.168.8.156:3080/',
      api_key: 'secret-key',
      session: 'default',
      ...overrides,
    },
  };
}

const SENDER = 4242;

describe('message command', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('accepts "message <number> <text>" on the channel', () => {
    assert.equal(message.accept({ data: 'message +15551234567 Hello there', type: 'broadcast' }), true);
    assert.equal(message.accept({ data: 'Message 15551234567 On our way', type: 'broadcast' }), true);
  });

  it('rejects DMs and malformed commands', () => {
    assert.equal(message.accept({ data: 'message +15551234567 Hello', type: 'direct' }), false);
    assert.equal(message.accept({ data: 'message +15551234567', type: 'broadcast' }), false);
    assert.equal(message.accept({ data: 'message', type: 'broadcast' }), false);
    assert.equal(message.accept({ data: 'ask something', type: 'broadcast' }), false);
  });

  it('reports when not configured', async () => {
    const device = fakeDevice();
    await message.handle(
      {
        data: 'message +15551234567 Hello', type: 'broadcast', channel: 1, from: SENDER,
      },
      {},
      device,
      { error: () => {} },
    );
    assert.equal(device.sent.length, 1);
    assert.match(device.sent[0].text, /not configured.*WAHA URL/i);
  });

  it('rejects invalid phone numbers without calling fetch', async () => {
    let fetchCalled = false;
    global.fetch = async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({}) };
    };

    const device = fakeDevice();
    await message.handle(
      {
        data: 'message not-a-number Hello', type: 'broadcast', channel: 1, from: SENDER,
      },
      wahaSettings(),
      device,
      { debug: () => {}, error: () => {} },
    );

    assert.equal(fetchCalled, false);
    assert.equal(device.sent.length, 1);
    assert.match(device.sent[0].text, /invalid whatsapp number/i);
  });

  it('sends via WAHA from the dedicated number session and confirms on channel', async () => {
    let capturedUrl;
    let capturedOptions;
    global.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return {
        ok: true,
        json: async () => ({ id: 'true_15551234567@c.us_AAA', fromMe: true }),
      };
    };

    const device = fakeDevice();
    await message.handle(
      {
        data: 'message +1-555-123-4567 Anchored safely in the bay',
        type: 'broadcast',
        channel: 2,
        from: SENDER,
      },
      wahaSettings(),
      device,
      { debug: () => {}, error: () => {} },
    );

    // Trailing slash on the configured URL must not produce "//api/sendText".
    assert.equal(capturedUrl, 'http://192.168.8.156:3080/api/sendText');
    assert.equal(capturedOptions.method, 'POST');
    assert.equal(capturedOptions.headers['X-Api-Key'], 'secret-key');
    assert.deepEqual(JSON.parse(capturedOptions.body), {
      session: 'default',
      chatId: '15551234567@c.us',
      text: 'From Mesh: Anchored safely in the bay',
    });

    assert.equal(device.sent.length, 1);
    assert.equal(device.sent[0].text, 'WhatsApp message sent to 15551234567');
    assert.equal(device.sent[0].destination, 'broadcast');
    assert.equal(device.sent[0].channel, 2);
    assert.equal(device.sent[0].wantAck, false);
  });

  it('omits X-Api-Key when no WAHA API key is configured', async () => {
    let capturedOptions;
    global.fetch = async (url, options) => {
      capturedOptions = options;
      return { ok: true, json: async () => ({}) };
    };

    const device = fakeDevice();
    await message.handle(
      {
        data: 'message 15551234567 Hi', type: 'broadcast', channel: 1, from: SENDER,
      },
      wahaSettings({ api_key: '' }),
      device,
      { debug: () => {}, error: () => {} },
    );

    assert.equal('X-Api-Key' in capturedOptions.headers, false);
  });

  it('supports custom or empty message_prefix', async () => {
    let capturedBody;
    global.fetch = async (url, options) => {
      capturedBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({}) };
    };

    const device = fakeDevice();
    await message.handle(
      {
        data: 'message 15551234567 Hi', type: 'broadcast', channel: 1, from: SENDER,
      },
      wahaSettings({ message_prefix: '' }),
      device,
      { debug: () => {}, error: () => {} },
    );
    assert.equal(capturedBody.text, 'Hi');
  });

  it('reports failure when WAHA rejects the message', async () => {
    global.fetch = async () => ({
      ok: false,
      status: 422,
      json: async () => ({ message: 'Session "default" is not authenticated' }),
    });

    const errors = [];
    const device = fakeDevice();
    await message.handle(
      {
        data: 'message +15551234567 Hello', type: 'broadcast', channel: 1, from: SENDER,
      },
      wahaSettings(),
      device,
      { debug: () => {}, error: (e) => errors.push(e) },
    );

    assert.equal(errors.length, 1);
    assert.match(errors[0], /422/);
    assert.match(errors[0], /not authenticated/);
    assert.equal(device.sent.length, 1);
    assert.match(device.sent[0].text, /failed to send whatsapp message/i);
  });
});
