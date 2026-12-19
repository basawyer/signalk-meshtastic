exports.ping = require('./ping');
exports.boatinfo = require('./boatinfo');
exports.askLocal = require('./askLocal');
exports.ask = require('./ask');
exports.message = require('./message');

const { sendChannelBroadcast } = require('./askHelpers');

exports.help = {
  example: 'Help',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => (msg.type !== 'direct' && msg.data.toLowerCase() === 'help'),
  handle: (msg, settings, device, app) => {
    const commands = Object.keys(exports)
      .filter((cmd) => exports[cmd].example)
      .map((cmd) => exports[cmd].example);
    const channel = Number.isInteger(msg.channel) ? msg.channel : 0;
    return sendChannelBroadcast(
      device,
      app,
      `Commands: ${commands.join(', ')}`,
      channel,
      'Help reply',
    );
  },
};
