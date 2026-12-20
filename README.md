# doimus-mqtt

Generic MQTT bridge for any MQTT-enabled device.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-mqtt", "source": "github", "native": true`
2. Requires an MQTT broker on your LAN (e.g. Mosquitto).

## Config

| Field | Type | Description |
|---|---|---|
| `brokerUrl` | string | MQTT broker URL |
| `username` | string | MQTT username (optional) |
| `password` | string | MQTT password (optional) |
| `discovery` | boolean | Auto-discover Tasmota devices (default: true) |
| `devices` | JSON array | Optional manual device configuration (see below) |

### Tasmota auto-discovery

With `discovery` enabled the plugin listens on `tasmota/discovery/+/config`
and creates Doimus devices automatically:

- Relays (`rl` 1) become **switch** devices; light channels (`rl` 2) become
  **light** devices (dimmable lights also get a brightness control when the
  light subtype supports it). Friendly names (`fn`) become device names.
- Commands use the Tasmota full topic (`ft`) and prefixes (`tp`):
  `POWER<n>` for power and `Dimmer` for brightness.
- State is read from `tele/<topic>/STATE` and `stat/<topic>/RESULT`.
- The first `tele/<topic>/SENSOR` message creates one additional **sensor**
  device for the Tasmota unit with the sensor readings it publishes: power,
  voltage, current, energy (kWh), temperature and humidity.
- Shutter channels (`rl` 3) are not discovered and are logged as skipped.

Manual `devices` entries still work alongside discovery.

### Device Configuration

Each device in the JSON array:

```json
{
  "id": "mqtt-light-1",
  "name": "Living Room Light",
  "type": "light",
  "capabilities": ["on", "brightness"],
  "stateTopic": "living/light/state",
  "setTopic": "living/light/set",
  "payloadTemplate": "{\"on\":%on%,\"brightness\":%brightness%}"
}
```

**Fields:**
- `type` — any Doimus device type (light, switch, sensor, thermostat, etc.)
- `capabilities` — list of state keys to extract from MQTT payload
- `stateTopic` — device publishes state here; plugin subscribes
- `setTopic` — plugin publishes commands here
- `payloadTemplate` — optional template for set payload. Uses `%on%`, `%value%`, `%key%` placeholders
- `qos` — MQTT QoS level (default: 0)

Based on [homebridge-mqttthing](https://github.com/arachnetech/homebridge-mqttthing) (Apache-2.0).

## License

Released under the [Apache License 2.0](LICENSE.md).
The Doimus name and logo are trademarks and are not licensed under this license.
