const { sendChannelBroadcast } = require('./askHelpers');

module.exports = {
  example: 'Ping',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => (msg.type !== 'direct' && msg.data.toLowerCase() === 'ping'),
  handle: (msg, settings, device, app) => {
    const channel = Number.isInteger(msg.channel) ? msg.channel : 0;
    return sendChannelBroadcast(device, app, 'Pong', channel, 'Ping reply');
  },
};
