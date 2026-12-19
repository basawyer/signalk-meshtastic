const { readFile, writeFile } = require('fs/promises');
const { join } = require('path');

const commands = require('./commands/index');
const { sendReply } = require('./commands/askHelpers');
const { sendNotification, sendReminders } = require('./notifications');
const { forwardingEnabled, startWhatsAppPoller } = require('./whatsappInbound');

if (!global.crypto) {
  // Older Node.js versions (like the one bundled in Venus OS
  // don't have crypto module available
  // eslint-disable-next-line global-require
  global.crypto = require('node:crypto');
}

// The ES modules we'll need to import
let MeshDevice;
let TransportHTTP;
let TransportNode;
let create;
let toBinary;
let Protobuf;

// Keep a map of ongoing notification episodes
const episodes = new Map();

function getNodeContext(app, node, nodeNum) {
  if (node.thisNode) {
    return 'vessels.self';
  }
  // Create context for other nodes
  // Associate nodes with AIS vessels if callsign available
  if (!app.signalk.root.vessels) {
    return null;
  }
  if (!node.longName) {
    return null;
  }
  // Match the "Some node name DE CALLSIGN" pattern
  const matched = node.longName.match(/.* DE ([A-Z0-9]{4,})$/);
  if (matched && matched[1]) {
    if (node.mmsi) {
      // We've already associated this node with an MMSI so no need for lookup
      return `vessels.urn:mrn:imo:mmsi:${node.mmsi}`;
    }
    const callsignPath = Object.keys(app.signalk.root.vessels)
      .find((vesselCtx) => {
        const vessel = app.signalk.root.vessels[vesselCtx];
        if (!vessel.communication || !vessel.communication.callsignVhf) {
          return false;
        }
        if (vessel.communication.callsignVhf === matched[1]) {
          return true;
        }
        return false;
      });
    if (callsignPath) {
      return `vessels.${callsignPath}`;
    }
    return null;
  }
  if (!nodeNum) {
    return null;
  }
  return `meshtastic.urn:meshtastic:node:${nodeNum}`;
}

function nodeToSignalK(app, node, nodeInfo) {
  const context = getNodeContext(app, node, nodeInfo.num);
  if (!context || (context === 'vessels.self' && !node.thisNode)) {
    return undefined;
  }
  const values = [
    {
      path: 'communication.meshtastic.nodeNum',
      value: nodeInfo.num,
    },
    {
      path: 'communication.meshtastic.shortName',
      value: nodeInfo.user.shortName,
    },
    {
      path: 'communication.meshtastic.longName',
      value: nodeInfo.user.longName,
    },
  ];

  if (nodeInfo.position && Number.isFinite(nodeInfo.position.latitudeI)) {
    values.push({
      path: 'navigation.position',
      value: {
        latitude: nodeInfo.position.latitudeI * 1e-7,
        longitude: nodeInfo.position.longitudeI * 1e-7,
      },
    });
  }

  let role = 'client';
  switch (nodeInfo.user.role) {
    case 1: {
      role = 'client_mute';
      break;
    }
    case 2: {
      role = 'router';
      break;
    }
    case 3: {
      role = 'router_client';
      break;
    }
    case 4: {
      role = 'repeater';
      break;
    }
    case 5: {
      role = 'tracker';
      break;
    }
    case 6: {
      role = 'sensor';
      break;
    }
    case 7: {
      role = 'tak';
      break;
    }
    case 8: {
      role = 'client_hidden';
      break;
    }
    case 9: {
      role = 'lost_and_found';
      break;
    }
    case 10: {
      role = 'tak_tracker';
      break;
    }
    case 11: {
      role = 'router_late';
      break;
    }
    case 12: {
      role = 'client_base';
      break;
    }
    default: {
      break;
    }
  }
  values.push({
    path: 'communication.meshtastic.role',
    value: role,
  });

  if (context.indexOf('meshtastic.urn') === 0) {
    values.push({
      path: '',
      value: {
        name: nodeInfo.user.longName,
      },
    });
  }

  app.handleMessage('signalk-meshtastic', {
    context,
    updates: [
      {
        source: {
          label: 'signalk-meshtastic',
          src: nodeInfo.num,
        },
        timestamp: new Date().toISOString(),
        values,
      },
    ],
  });

  return context;
}

module.exports = (app) => {
  const plugin = {};
  let device;
  let watchdog;
  let watchdogTriggered = 0;
  // Guards against a single disconnect turning into a hot reconnect loop
  let restarting = false;
  let restartTimer;
  // How long to wait before reconnecting after a disconnect
  const restartDelay = 5000;
  const unsubscribes = {
    signalk: [],
    meshtastic: [],
  };
  const nodes = {};
  let reminderInterval;
  let stopWhatsAppPoller;
  plugin.id = 'signalk-meshtastic';
  plugin.name = 'Meshtastic (by basawyer)';
  plugin.description = 'Connect Signal K with the Meshtastic LoRa mesh network';

  // Workaround for loading ESM library
  import('@meshtastic/core')
    .then((lib) => {
      MeshDevice = lib.MeshDevice;
      Protobuf = lib.Protobuf;
      return import('@meshtastic/transport-http');
    })
    .then((lib) => {
      TransportHTTP = lib.TransportHTTP;
      return import('@meshtastic/transport-node');
    })
    .then((lib) => {
      TransportNode = lib.TransportNode;
      return import('@bufbuild/protobuf');
    })
    .then((lib) => {
      create = lib.create;
      toBinary = lib.toBinary;
      if (app.setPluginStatus) {
        app.setPluginStatus('Meshtastic library loaded');
      }
    })
    .catch((e) => {
      app.setPluginError(`Failed to load Meshtastic library: ${e.message}`);
    });

  plugin.start = (settings, restart) => {
    if (!toBinary) {
      if (app.setPluginStatus) {
        app.setPluginStatus('Waiting for Meshtastic library to load');
      }
      if (!app.getDataDirPath) {
        return;
      }
      setTimeout(() => {
        plugin.start(settings, restart);
      }, 1);
      return;
    }

    // A fresh start has begun, so allow future disconnects to trigger a restart
    restarting = false;

    // Restart at most once per disconnect, and only after a short backoff so a
    // flapping connection doesn't spin at ~1s intervals
    function triggerRestart(reason) {
      if (restarting) {
        return;
      }
      restarting = true;
      app.debug(`${reason}; reconnecting in ${restartDelay / 1000}s`);
      restartTimer = setTimeout(() => {
        restart(settings);
      }, restartDelay);
    }

    const nodeDbFile = join(app.getDataDirPath(), 'node-db.json');

    // Re-send alarms that have stayed active longer than the reminder interval
    reminderInterval = setInterval(() => {
      if (!device) {
        // Not connected to Meshtastic yet
        return;
      }
      sendReminders(episodes, settings, device, app);
    }, 60000);

    if (forwardingEnabled(settings.whatsapp)) {
      const forwardChannel = settings.device
        && Number.isInteger(settings.device.channel)
        ? settings.device.channel
        : 1;
      stopWhatsAppPoller = startWhatsAppPoller(settings.whatsapp, app, (pages) => {
        if (!device || device.deviceStatus !== 7) {
          app.error('Dropping incoming WhatsApp message: Meshtastic node not connected');
          return Promise.resolve();
        }
        return sendReply(device, app, pages, 'broadcast', forwardChannel);
      });
    }

    function setWatchdog() {
      // Clear previous watchdog. This runs on every incoming packet, so only
      // log when we're recovering from a previous trigger to avoid log spam.
      if (watchdogTriggered > 0) {
        app.debug(`Watchdog reset after ${watchdogTriggered} trigger(s)`);
      }
      if (watchdog) {
        clearTimeout(watchdog);
      }
      const minutes = 10;
      // If we haven't been called in 10min, restart plugin
      watchdog = setTimeout(() => {
        watchdogTriggered += 1;
        app.debug(`Watchdog ${watchdogTriggered} triggered, no packets seen in ${minutes}min`);
        app.error(`Watchdog ${watchdogTriggered} triggered, no packets seen in ${minutes}min`);
        triggerRestart('Watchdog triggered');
      }, 60000 * minutes);
    }

    function writeNodeDb() {
      writeFile(nodeDbFile, JSON.stringify(nodes, null, 2), 'utf-8')
        .catch((e) => {
          app.error(`Failed to store node DB: ${e.message}`);
        });
    }

    function setConnectionStatus() {
      setWatchdog();
      const now = new Date();
      const nodesOnline = Object.keys(nodes)
        .filter((nodeId) => {
          if (nodes[nodeId].thisNode) {
            // Ignore own node
            return false;
          }
          if (!nodes[nodeId].seen) {
            // Somehow never seen
            return false;
          }
          // Online treshold, should be same as NUM_ONLINE_SECS in Meshtastic fw
          const onlineSecs = 60 * 60 * 2;
          if (nodes[nodeId].seen.getTime() > now.getTime() - (onlineSecs * 1000)) {
            // Seen in last 10min
            return true;
          }
          return false;
        });
      let deviceState = 'unknown status';
      switch (device.deviceStatus) {
        case 1: {
          deviceState = 'restarting';
          break;
        }
        case 2: {
          deviceState = 'disconnected';
          break;
        }
        case 3: {
          deviceState = 'connecting';
          break;
        }
        case 4: {
          deviceState = 'reconnecting';
          break;
        }
        case 5: {
          deviceState = 'connected';
          break;
        }
        case 6: {
          deviceState = 'configuring';
          break;
        }
        case 7: {
          deviceState = 'configured';
          break;
        }
        default: {
          break;
        }
      }
      app.setPluginStatus(`${deviceState.charAt(0).toUpperCase() + deviceState.slice(1)} node at ${settings.device.address} can see ${nodesOnline.length} Meshtastic nodes`);
      let selfId = 'XX';
      Object.keys(nodes).forEach((nodeId) => {
        if (nodes[nodeId].thisNode) {
          selfId = nodeId;
        }
      });

      app.handleMessage('signalk-meshtastic', {
        context: 'vessels.self',
        updates: [
          {
            source: {
              label: 'signalk-meshtastic',
              src: selfId,
            },
            timestamp: new Date().toISOString(),
            values: [
              {
                path: 'communication.meshtastic.nodesVisible',
                value: nodesOnline.length,
              },
              {
                path: 'communication.meshtastic.deviceState',
                value: deviceState,
              },
              {
                path: 'communication.meshtastic.deviceStateNum',
                value: device.deviceStatus,
              },
            ],
          },
        ],
      });
    }

    function sendMeta() {
      app.handleMessage('signalk-meshtastic', {
        updates: [
          {
            meta: [
              {
                path: 'communication.meshtastic.airUtilTx',
                value: {
                  units: 'ratio',
                  displayName: 'AirUtilTX',
                  description: 'Utilization for the current channel, including well formed TX, RX and malformed RX (aka noise)',
                },
              },
              {
                path: 'communication.meshtastic.channelUtilization',
                value: {
                  units: 'ratio',
                  displayName: 'ChUtil',
                  description: 'Percent of airtime for transmission used within the last hour',
                },
              },
              {
                path: 'communication.meshtastic.longName',
                value: {
                  displayName: 'Long name',
                  description: 'Full name for the node',
                },
              },
              {
                path: 'communication.meshtastic.shortName',
                value: {
                  displayName: 'Short name',
                  description: 'A VERY short name, ideally two characters',
                },
              },
              {
                path: 'communication.meshtastic.role',
                value: {
                  displayName: 'Role',
                  description: '`User\'s role in the mesh',
                },
              },
              {
                path: 'communication.meshtastic.nodeNum',
                value: {
                  displayName: 'Node number',
                  description: 'A globally unique ID string for this node',
                },
              },
              {
                path: 'communication.meshtastic.nodesVisible',
                value: {
                  displayName: 'Nodes visible',
                  description: 'Number of nodes currently visible to this node',
                },
              },
              {
                path: 'communication.meshtastic.deviceState',
                value: {
                  displayName: 'Device state',
                  description: 'State of connection to the Meshtastic device',
                },
              },
              {
                path: 'communication.meshtastic.deviceStateNum',
                value: {
                  displayName: 'Device state number',
                  description: 'State of connection to the Meshtastic device as numeric value',
                  zones: [
                    {
                      state: 'warn',
                      lower: 0,
                      upper: 6,
                      message: 'Not connected to Meshtastic device',
                    },
                  ],
                },
              },
              {
                path: 'communication.meshtastic.uptime',
                value: {
                  displayName: 'Uptime',
                  description: 'How long the device has been running since the last reboot',
                  units: 's',
                },
              },
            ],
          },
        ],
      });
    }

    if (app.setPluginStatus) {
      app.setPluginStatus('Loading Meshtastic node database');
    }
    readFile(nodeDbFile, 'utf-8')
      .catch(() => '{}')
      .then((nodeDb) => {
        let nodeDbData;
        try {
          nodeDbData = JSON.parse(nodeDb);
        } catch (e) {
          app.debug('Error reading Node DB file', e);
          nodeDbData = {};
        }
        Object.keys(nodeDbData)
          .forEach((nodeNum) => {
            nodes[nodeNum] = nodeDbData[nodeNum];
            if (nodeDbData[nodeNum].seen) {
              nodes[nodeNum].seen = new Date(nodeDbData[nodeNum].seen);
            }
          });
        app.setPluginStatus(`Connecting to Meshtastic node ${settings.device.address}`);
        sendMeta();
        if (settings.device && settings.device.transport === 'http') {
          return TransportHTTP.create(settings.device.address);
        }
        // Give the TCP socket a timeout well above the heartbeat interval,
        // otherwise a slightly-late heartbeat lets the socket time out and
        // triggers a spurious disconnect/restart
        const heartbeatInterval = settings.device.heartbeat_interval || 60000;
        return TransportNode.create(settings.device.address, 4403, heartbeatInterval * 3);
      })
      .then((transport) => {
        device = new MeshDevice(transport);
        unsubscribes.meshtastic.push(
          device.events.onDeviceStatus.subscribe((state) => {
            setConnectionStatus();
            if (state === 2) {
              // Disconnected
              triggerRestart('Received disconnect event');
            }
          }),
          device.events.onMyNodeInfo.subscribe((myNodeInfo) => {
            if (!nodes[myNodeInfo.myNodeNum]) {
              nodes[myNodeInfo.myNodeNum] = {};
            }
            nodes[myNodeInfo.myNodeNum].thisNode = true;
            setConnectionStatus();
          }),
          device.events.onNodeInfoPacket.subscribe((nodeInfo) => {
            if (!nodes[nodeInfo.num]) {
              nodes[nodeInfo.num] = {};
            }
            if (!nodeInfo.user) {
              return;
            }
            nodes[nodeInfo.num].longName = nodeInfo.user.longName;
            nodes[nodeInfo.num].shortName = nodeInfo.user.shortName;
            if (!nodes[nodeInfo.num].publicKey) {
              // Only store the public key once to prevent spoofing
              nodes[nodeInfo.num].publicKey = Buffer.from(nodeInfo.user.publicKey).toString('base64');
            }
            nodes[nodeInfo.num].seen = new Date(nodeInfo.lastHeard * 1000);
            if (nodes[nodeInfo.num].seen > Date.now() - (1000 * 60 * 60 * 24 * 2)) {
              // Node seen less than a two days ago, register with SK
              const ctx = nodeToSignalK(app, nodes[nodeInfo.num], nodeInfo);
              if (ctx && ctx.indexOf('vessels.urn:mrn:imo:mmsi:') === 0) {
                // We have an MMSI match, store it
                nodes[nodeInfo.num].mmsi = ctx.split(':').at(-1);
              }
            }
            setConnectionStatus();
            writeNodeDb();
          }),
          device.events.onMeshPacket.subscribe((packet) => {
            if (!nodes[packet.from]) {
              nodes[packet.from] = {};
            }
            if (packet.rxTime) {
              const packetDate = new Date(packet.rxTime * 1000);
              if (packetDate > nodes[packet.from].seen) {
                nodes[packet.from].seen = packetDate;
              }
            }
            setConnectionStatus();
          }),
          device.events.onMessagePacket.subscribe((message) => {
            // The Meshtastic library locally echoes our own outgoing messages
            // back through this event (sendText uses echoResponse=true). Ignore
            // anything from our own node so we don't process our own replies as
            // commands.
            if (nodes[message.from] && nodes[message.from].thisNode) {
              return;
            }
            const commandChannel = settings.device
              && Number.isInteger(settings.device.channel)
              ? settings.device.channel
              : 1;
            // Commands are channel-only: ignore direct messages and any other
            // channel. No DMs are accepted or replied to.
            if (message.type === 'direct' || message.channel !== commandChannel) {
              return;
            }
            Object.keys(commands).forEach((cmd) => {
              const command = commands[cmd];
              if (!command.accept(message, settings)) {
                return;
              }
              command.handle(message, settings, device, app, create, Protobuf)
                .then(() => {
                  app.debug(`Message "${message.data}" handled by command ${cmd}`);
                })
                .catch((err) => {
                  const reason = (err && err.message)
                    || (err && Number.isInteger(err.error) ? `routing error ${err.error}` : String(err));
                  app.debug(`Message "${message.data}" failed by command ${cmd}: ${reason}`);
                  app.error(`Command ${cmd} failed: ${reason}`);
                });
            });
          }),
          device.events.onTelemetryPacket.subscribe((packet) => {
            if (!nodes[packet.from]) {
              // Unknown node
              return;
            }
            if (packet.data && packet.data.time) {
              const telemetryDate = new Date(packet.data.time * 1000);
              if (telemetryDate > nodes[packet.from].seen) {
                nodes[packet.from].seen = telemetryDate;
              }
            }
            setConnectionStatus();
            const context = getNodeContext(app, nodes[packet.from], packet.from);
            if (!context) {
              // Not a vessel
              return;
            }
            if (packet.data.variant && packet.data.variant.case === 'deviceMetrics') {
              const values = [];
              if (context !== 'vessels.self' || nodes[packet.from].thisNode) {
                values.push(
                  {
                    path: 'communication.meshtastic.uptime',
                    value: packet.data.variant.value.uptimeSeconds,
                  },
                  {
                    path: 'communication.meshtastic.airUtilTx',
                    value: packet.data.variant.value.airUtilTx / 100,
                  },
                  {
                    path: 'communication.meshtastic.channelUtilization',
                    value: packet.data.variant.value.channelUtilization / 100,
                  },
                );
              }
              values.push(
                {
                  path: `electrical.batteries.${packet.from}.capacity.stateOfCharge`,
                  value: packet.data.variant.value.batteryLevel / 100,
                },
                {
                  path: `electrical.batteries.${packet.from}.voltage`,
                  value: packet.data.variant.value.voltage,
                },
              );
              app.handleMessage('signalk-meshtastic', {
                context,
                updates: [
                  {
                    source: {
                      label: 'signalk-meshtastic',
                      src: packet.from,
                    },
                    timestamp: new Date().toISOString(),
                    values,
                  },
                ],
              });
              return;
            }
            if (packet.data.variant && packet.data.variant.case === 'environmentMetrics') {
              if (context === 'vessels.self') {
                // We don't need to loop back here
                return;
              }
              const values = [
                {
                  path: 'environment.outside.temperature',
                  value: packet.data.variant.value.temperature + 273.15,
                },
              ];
              if (packet.data.variant.value.windDirection) {
                values.push({
                  path: 'environment.wind.directionTrue',
                  value: packet.data.variant.value.windDirection * (Math.PI / 180),
                });
              }
              if (packet.data.variant.value.windSpeed) {
                values.push({
                  path: 'environment.wind.speedOverGround',
                  value: packet.data.variant.value.windSpeed,
                });
              }
              app.handleMessage('signalk-meshtastic', {
                context,
                updates: [
                  {
                    source: {
                      label: 'signalk-meshtastic',
                      src: packet.from,
                    },
                    timestamp: new Date().toISOString(),
                    values,
                  },
                ],
              });
            }
          }),
          device.events.onPositionPacket.subscribe((position) => {
            if (!nodes[position.from]) {
              // Unknown node
              return;
            }
            if (position.data && position.data.time) {
              const positionDate = new Date(position.data.time * 1000);
              if (positionDate > nodes[position.from].seen) {
                nodes[position.from].seen = positionDate;
              }
            }
            setConnectionStatus();
            const context = getNodeContext(app, nodes[position.from], position.from);
            if (!context) {
              // Not a vessel
              return;
            }
            if (context === 'vessels.self') {
              // We don't need to loop back here
              return;
            }
            let groundTrack = 0;
            if (position.data.groundTrack) {
              groundTrack = position.data.groundTrack * 1e-5 * (Math.PI / 180);
            }
            const values = [
              {
                path: 'navigation.position',
                value: {
                  latitude: position.data.latitudeI * 1e-7,
                  longitude: position.data.longitudeI * 1e-7,
                },
              },
              {
                path: 'navigation.speedOverGround',
                value: position.data.groundSpeed || 0,
              },
              {
                path: 'navigation.courseOverGroundTrue',
                value: groundTrack,
              },
              {
                path: 'navigation.gnss.satellites',
                value: position.data.satsInView,
              },
              {
                path: 'navigation.gnss.antennaAltitude',
                value: position.data.altitude || 0,
              },
            ];
            app.handleMessage('signalk-meshtastic', {
              context,
              updates: [
                {
                  source: {
                    label: 'signalk-meshtastic',
                    src: position.from,
                  },
                  timestamp: new Date().toISOString(),
                  values,
                },
              ],
            });
            if (context && context.indexOf('vessels.urn:mrn:imo:mmsi:') === 0) {
              // We have an MMSI match, store it
              nodes[position.from].mmsi = context.split(':').at(-1);
            }
            writeNodeDb();
          }),
        );

        // Subscribe to Signal K values we may want to transmit to Meshtastic
        app.subscriptionmanager.subscribe(
          {
            context: 'vessels.self',
            subscribe: [
              {
                path: 'navigation.position',
                period: 600000,
              },
              {
                path: 'notifications.*',
                policy: 'instant',
              },
            ],
          },
          unsubscribes.signalk,
          (subscriptionError) => {
            app.error(`Error: ${subscriptionError}`);
          },
          (delta) => {
            if (!delta.updates) {
              return;
            }
            delta.updates.forEach((u) => {
              if (!u.values) {
                return;
              }
              u.values.forEach((v) => {
                if (v.path === 'navigation.position') {
                  if (!device || device.deviceStatus !== 7) {
                    // Not connected and configured yet; sending an ACK-tracked
                    // admin packet now would fail with "Packet does not exist"
                    return;
                  }
                  if (!Number.isFinite(v.value.latitude)
                    || !Number.isFinite(v.value.longitude)) {
                    // No position
                    return;
                  }
                  device.setFixedPosition(v.value.latitude, v.value.longitude)
                    .catch((e) => app.error(`Failed to set node position: ${e.message}`));
                  return;
                }
                if (v.path.indexOf('notifications.') === 0) {
                  sendNotification(v.path, v.value, episodes, settings, device, app);
                }
              });
            });
          },
        );

        device.log.settings.minLevel = settings.device.log_level;
        return device.configure();
      })
      .then(() => {
        app.debug(`Connected and configured with Meshtastic node ${settings.device.address}`);
        app.setPluginStatus(`Connected to Meshtastic node ${settings.device.address}`);
        if (device) {
          device.setHeartbeatInterval(settings.device.heartbeat_interval || 60000);
        }
      })
      .catch((e) => {
        // Couldn't find node, possibly due to a node restart/crash
        // Try connecting again after a while
        app.error(`Unable to connect to node ${settings.device.address}: ${e.code} ${e.message}. Retrying`);
        triggerRestart('Failed initial connect/configure');
      });
  };
  plugin.stop = () => {
    if (reminderInterval) {
      clearInterval(reminderInterval);
    }
    if (stopWhatsAppPoller) {
      stopWhatsAppPoller();
      stopWhatsAppPoller = undefined;
    }
    if (watchdog) {
      clearTimeout(watchdog);
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    unsubscribes.signalk.forEach((f) => f());
    unsubscribes.signalk = [];
    unsubscribes.meshtastic.forEach((f) => f());
    unsubscribes.meshtastic = [];
    episodes.clear();

    if (!device || device.deviceStatus === 2) {
      return;
    }
    device.disconnect()
      .catch((e) => {
        app.error(`Failed to disconnect: ${e.message}`);
      });
  };
  plugin.schema = () => {
    const schema = {
      type: 'object',
      properties: {
        device: {
          type: 'object',
          title: 'Meshtastic device settings',
          properties: {
            transport: {
              type: 'string',
              default: 'tcp',
              title: 'How to connect to the boat Meshtastic node',
              oneOf: [
                {
                  const: 'tcp',
                  title: 'TCP (nodes connected to same network, typically ESP32)',
                },
                {
                  const: 'http',
                  title: 'HTTP (nodes connected to same network, typically ESP32)',
                },
              ],
            },
            address: {
              type: 'string',
              default: 'meshtastic.local',
              title: 'Address of the Meshtastic node',
            },
            channel: {
              type: 'integer',
              title: 'Meshtastic channel index for alerts and commands (0-7, where 0 is the public primary channel)',
              default: 1,
              minimum: 0,
              maximum: 7,
            },
            log_level: {
              type: 'integer',
              default: 6,
              title: 'Meshtastic log level',
            },
            heartbeat_interval: {
              type: 'integer',
              default: 60000,
              title: 'Heartbeat interval (milliseconds)',
            },
          },
        },
        boat_info: {
          type: 'object',
          title: 'Boat info command',
          properties: {
            battery: {
              type: 'string',
              title: 'Battery instance id used in the reply (e.g. "house" or "0")',
              default: 'house',
            },
          },
        },
        ask: {
          type: 'object',
          title: 'Ask command',
          properties: {
            anthropic_api_key: {
              type: 'string',
              title: 'Anthropic (Claude) API key. Leave empty to disable.',
              default: '',
            },
            model: {
              type: 'string',
              title: 'Claude model',
              default: 'claude-haiku-4-5',
            },
            add_notes: {
              type: 'boolean',
              title: 'Add Signal K notes for location answers',
              description: 'If enabled, when Claude\'s answer refers to a specific place it stores a Signal K note with that place\'s name, coordinates, and the answer text (requires the Resources API / Freeboard). The mesh reply is then suffixed with "note added". Leave off if you do not have a resources provider.',
              default: false,
            },
          },
        },
        kiwix_llm: {
          type: 'object',
          title: 'Kiwix LLM Server',
          properties: {
            enabled: {
              type: 'boolean',
              title: 'Enable offline Ask local via Kiwix LLM Server',
              default: false,
            },
            url: {
              type: 'string',
              title: 'Kiwix LLM Server URL',
              description: 'Base URL of the kiwix_llm_server, e.g. http://192.168.8.156:8000',
              default: 'http://192.168.8.156:8000',
            },
            fallback_from_ask: {
              type: 'boolean',
              title: 'Fallback to Kiwix LLM Server for Ask',
              description: 'If enabled, when the Claude Ask command fails or Claude does not know the answer, notify the mesh and query the offline Kiwix LLM Server instead (requires Enabled above).',
              default: false,
            },
          },
        },
        whatsapp: {
          type: 'object',
          title: 'WhatsApp message command',
          description: 'Sends and receives via a self-hosted WAHA bridge using a dedicated boat WhatsApp number (see scripts/setup-waha.sh).',
          properties: {
            url: {
              type: 'string',
              title: 'WAHA base URL',
              description: 'Base URL of the self-hosted WAHA bridge on the Signal K host or LAN, e.g. http://192.168.8.156:3080. Link your dedicated WhatsApp number to the WAHA session once via QR code; that number becomes the sender.',
              default: 'http://localhost:3080',
            },
            api_key: {
              type: 'string',
              title: 'WAHA API key (X-Api-Key). Leave empty if WAHA has no API key set.',
              default: '',
            },
            session: {
              type: 'string',
              title: 'WAHA session name',
              default: 'default',
            },
            message_prefix: {
              type: 'string',
              title: 'Prefix for outgoing WhatsApp messages (leave empty for none)',
              default: 'From Mesh: ',
            },
            forward_incoming: {
              type: 'boolean',
              title: 'Forward incoming WhatsApp messages to Meshtastic',
              description: 'Polls WAHA for direct messages received on the dedicated WhatsApp number and broadcasts them to the command channel. Outbound requests only — no listening port needed.',
              default: false,
            },
            poll_interval_seconds: {
              type: 'integer',
              title: 'Incoming WhatsApp poll interval (seconds)',
              default: 120,
              minimum: 10,
            },
          },
        },
      },
    };
    return schema;
  };

  return plugin;
};
