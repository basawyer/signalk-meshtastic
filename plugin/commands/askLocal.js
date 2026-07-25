const {
  paginate,
  sendReply,
  replyDestination,
  replyChannel,
} = require('./askHelpers');
const { isEnabled, askKiwix } = require('../kiwixLlm');

const regex = /^ask\s+local\s+(.+)/i;

module.exports = {
  example: 'Ask local <question>',
  // Only accept on the configured channel, never in direct messages.
  accept: (msg) => msg.type !== 'direct' && regex.test(msg.data.trim()),
  handle: async (msg, settings, device, app) => {
    const match = msg.data.trim().match(regex);
    const question = match[1].trim();
    const destination = replyDestination(msg);
    const channel = replyChannel(msg);

    if (!isEnabled(settings)) {
      return sendReply(
        device,
        app,
        ['Ask local is not configured (enable Kiwix LLM Server)'],
        destination,
        channel,
      );
    }

    let answer;
    try {
      answer = await askKiwix(question, settings, app);
    } catch (err) {
      if (app && app.error) {
        app.error(`Ask local failed: ${err.message}`);
      }
      return sendReply(
        device,
        app,
        ['Unable to reach offline assistant right now'],
        destination,
        channel,
      );
    }

    return sendReply(device, app, paginate(answer), destination, channel);
  },
};
