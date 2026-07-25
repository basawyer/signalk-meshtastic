Signal K integration with Meshtastic
====================================

This plugin enables vessels running [Signal K](https://signalk.org) to interact with the [Meshtastic](https://meshtastic.org) mesh network. Meshtastic allows radio communications between relatively inexpensive LoRa devices over long distances. The Signal K Meshtastic plugin allows seeing telemetry and receiving alerts from your vessel while ashore.

If desired, telemetry and position information can also be shared between multiple Meshtastic-using vessels, making it effectively a "pseudo-AIS" system.

![Basic Meshtastic communications](https://github.com/meri-imperiumi/signalk-meshtastic/raw/main/doc/meshtastic-bequia.png)

Being a mesh network, there is no need for external telecommunications infrastructure or monthly payments. This means communication between Meshtastic devices onboard and on shore can work just as well in the Finnish Archipelago Sea as in the Tuamotus. In more densely populated places communications may benefit from other Meshtastic users relaying the messages, making it possible to communicate with the boat across a city.

This plugin is designed to work with regular unmodified Meshtastic devices and settings. You can keep your boat and other Meshtastic nodes either in the public channel, or [set up your private mesh](https://meshtastic.org/docs/configuration/tips/#not-sharing-your-location). With a private channel the location of your devices won't be visible to the public, and communications between them will be encrypted.

Many different kinds of Meshtastic devices are available, from basic microcontroller boards to ready-to-go consumer devices. Some are entirely standalone with screens and keyboards, and others need a smartphone app.

[Here is a good introduction](https://tech.gillyb.net/understanding-meshtastic-off-grid-communication-made-simple/) to Meshtastic:
> Picture this: you’re a family is anchored in a bay. Parents are hiking inland, kids are visiting friends on another boat, and you’re on your boat (“Boat Node”) in the middle. When the kids send, “What’s for dinner?”, Meshtastic uses “flood routing” to make sure it reaches everyone.
> Here’s how it works:
> - The kids’ node sends the message.
> - Boat Node receives it and decides, “This is new—let’s pass it on!”
> - Boat Node rebroadcasts the message.
> - Parents’ node, unable to hear the kids directly, receives it through Boat Node.

There's also an [introduction to signalk-meshtastic](https://signalk.org/2025/signalk-meshtastic/) on the Signal K website.

## Status

In production use on several boats.

## Features

* Connect to a Meshtastic node via HTTP or TCP
  * Keep a persistent database of all seen Meshtastic nodes
  * Note: Serial transport support was removed in 1.3.0 to comply with [postinstall deprecation](https://demo.signalk.org/documentation/Developing/Plugins/Publishing_to_The_AppStore.html#important-avoid-install-time-scripts)
* Update Meshtastic node position from Signal K GNSS position
* Send Signal K alerts as Meshtastic text messages
 * Alerts are broadcast on the configured Meshtastic channel (`device.channel` setting, defaults to `1`; set to `0` for the public primary channel)
* Control Signal K with Meshtastic messages (via a direct message to the boat node or on the configured channel):
 * Query live vessel status (_"Boat info"_) — only accepted on the configured channel (not via DM); the reply is sent as a direct message back to the requester
 * Ask Claude a question and get a succinct answer (_"Ask what is the capital of Thailand"_), requires an Anthropic API key in the Ask settings; only accepted on the configured channel (not via DM), with the reply sent as a direct message back to the requester. When `ask.add_notes` is enabled and the answer refers to a specific location, a Signal K note is stored (named for that place, with the answer as its text) and the reply is suffixed with `note added`
 * Ask the offline Kiwix LLM server (_"Ask local what is photosynthesis"_), requires the **Kiwix LLM Server** settings (`enabled` + `url`); same channel-only accept / DM reply pattern. Polls the async job for up to 10 minutes. Optionally enable **Fallback to Kiwix LLM Server for Ask** so a failed/unknown Claude `Ask` notifies the requester and retries offline
* Associate Meshtastic nodes with other (AIS) vessels based on the `Some node name DE <callsign>` pattern

## Planned features

* Guard mode to alert if the tracked dinghy moves
* Keeping a mileage log for the dinghy
* More text commands over Meshtastic to query vessel status etc

## Requirements

* This plugin running inside your Signal K installation
* One [Meshtastic device](https://meshtastic.org/docs/hardware/devices/) running and connected to the same network (typically boat WiFi) as Signal K. This should be an [ESP32 based](https://meshtastic.org/docs/hardware/devices/heltec-automation/lora32/?heltec=v3) device for WiFi connectivity.
* At least one additional Meshtastic device for the crew ashore. [Seeed T1000-e](https://meshtastic.org/docs/hardware/devices/seeed-studio/sensecap/card-tracker/) is a great option, but any battery-powered Meshtastic device will work. Having a device for each crew member is even better. In busy areas these should be set to [`CLIENT_MUTE` role](https://meshtastic.org/blog/choosing-the-right-device-role/)
* Optionally, a Meshtastic GPS tracker device installed in the dinghy
* Optionally, a [Meshtastic mast-top repeater](https://www.printables.com/model/1396221-meshtastic-boat-module-masthead) for greatly increased communications range

LoRa is line-of-sight communications quite similarly to VHF. Communications range would greatly benefit from a Meshtastic repeater installed high in the mast. Similarly, repeaters on nearby hills or high buildings can be helpful. But just with the boat node and the node carried by crew it should be possible to reach ranges of over 1km. We've been able to communicate at over 8km distances in our early tests in Curacao.

**Please note** that this plugin connects to the "boat node" as a client, meaning that while Signal K is running, the regular Meshtastic client app _won't be able to connect to the same device_. It is a good idea to [enable remote administration](https://meshtastic.org/docs/configuration/radio/security/#admin-key) so that you can modify the settings of the device over LoRa.

## Getting started

* Configure your "boat Meshtastic node" device so that it is connected to your boat network
* If you have a valid Ship Station License, add your callsign to the long name of the node. Typical pattern is `<Vessel name> DE <Callsign>`, for example _"Lille Oe DE DH8613"_<br>
  (yes, you need to use `DE` also for non-German vessels. This is radio slang for "this is", not a country code)
* Install and enable this plugin, and set up the connection details (IP address etc)
* Wait for some minutes for the plugin to see nearby Meshtastic nodes
* Configure the plugin: Meshtastic device settings (address, transport, channel), optional Boat info / Ask / Kiwix LLM Server settings

![](https://github.com/meri-imperiumi/signalk-meshtastic/raw/main/doc/config-crew-role.png)

## Changes

See [Changelog](CHANGELOG.md)
