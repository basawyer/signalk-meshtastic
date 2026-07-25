module.exports = {
  example: 'Ping',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => (msg.type !== 'direct' && msg.data.toLowerCase() === 'ping'),
  handle: (msg, settings, device) => {
    const channel = Number.isInteger(msg.channel) ? msg.channel : 0;
    return device.sendText('Pong', 'broadcast', false, channel);
  },
};
