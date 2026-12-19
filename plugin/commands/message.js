const {
  sendChannelBroadcast,
  replyChannel,
} = require('./askHelpers');

const DEFAULT_WAHA_SESSION = 'default';
const DEFAULT_MESSAGE_PREFIX = 'From Mesh: ';

// Match "Message <number> <text>"
const regex = /^message\s+(\S+)\s+([\s\S]+)/i;

function normalizePhoneNumber(raw) {
  const digits = raw.replace(/[\s\-()+]/g, '');
  if (!/^\d{7,15}$/.test(digits)) {
    return null;
  }
  return digits;
}

// Sends via a self-hosted WAHA bridge (https://waha.devlike.pro) running on
// or near the Signal K host. The dedicated boat number is linked once via QR
// code and WAHA acts as that logged-in WhatsApp client, so free-form text can
// be sent to any number at any time (no Meta template approval, no 24h
// customer-service window). See scripts/setup-waha.sh to set WAHA up.
async function sendViaWaha(to, body, whatsappSettings) {
  const baseUrl = whatsappSettings.url.replace(/\/+$/, '');
  const url = `${baseUrl}/api/sendText`;
  const headers = {
    'content-type': 'application/json',
  };
  if (whatsappSettings.api_key) {
    headers['X-Api-Key'] = whatsappSettings.api_key;
  }

  const prefix = typeof whatsappSettings.message_prefix === 'string'
    ? whatsappSettings.message_prefix
    : DEFAULT_MESSAGE_PREFIX;

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      session: whatsappSettings.session || DEFAULT_WAHA_SESSION,
      // WAHA addresses a direct chat by international number + "@c.us".
      // The session (and therefore the sender) is the dedicated boat number
      // linked to this WAHA session by QR code.
      chatId: `${to}@c.us`,
      text: `${prefix}${body}`,
    }),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const errorBody = await response.json();
      const message = (errorBody && errorBody.error && errorBody.error.message)
        || (errorBody && errorBody.message);
      detail = message ? `: ${message}` : `: ${JSON.stringify(errorBody)}`;
    } catch (e) {
      // Response body was not JSON; the status code alone will have to do.
    }
    throw new Error(`WhatsApp API returned ${response.status}${detail}`);
  }

  return response.json();
}

module.exports = {
  example: 'Message <number> <text>',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => msg.type !== 'direct' && regex.test(msg.data.trim()),
  handle: async (msg, settings, device, app) => {
    const match = msg.data.trim().match(regex);
    const rawNumber = match[1];
    const messageBody = match[2].trim();
    const channel = replyChannel(msg);
    const whatsappSettings = settings.whatsapp || {};

    if (!whatsappSettings.url) {
      return sendChannelBroadcast(
        device,
        app,
        'WhatsApp is not configured (missing WAHA URL)',
        channel,
        'WhatsApp reply',
      );
    }

    const to = normalizePhoneNumber(rawNumber);
    if (!to) {
      return sendChannelBroadcast(
        device,
        app,
        'Invalid WhatsApp number (use country code + digits, e.g. +15551234567)',
        channel,
        'WhatsApp reply',
      );
    }

    try {
      await sendViaWaha(to, messageBody, whatsappSettings);
    } catch (err) {
      if (app && app.error) {
        app.error(`WhatsApp message failed: ${err.message}`);
      }
      return sendChannelBroadcast(
        device,
        app,
        'Failed to send WhatsApp message',
        channel,
        'WhatsApp reply',
      );
    }

    return sendChannelBroadcast(
      device,
      app,
      `WhatsApp message sent to ${to}`,
      channel,
      'WhatsApp reply',
    );
  },
};
