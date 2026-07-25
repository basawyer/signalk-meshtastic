exports.ping = require('./ping');
exports.boatinfo = require('./boatinfo');
exports.askLocal = require('./askLocal');
exports.ask = require('./ask');

exports.help = {
  example: 'Help',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => (msg.type !== 'direct' && msg.data.toLowerCase() === 'help'),
  handle: (msg, settings, device) => {
    const commands = Object.keys(exports)
      .map((cmd) => exports[cmd].example);
    const channel = Number.isInteger(msg.channel) ? msg.channel : 0;
    return device.sendText(`Commands: ${commands.join(', ')}`, 'broadcast', false, channel);
  },
};
