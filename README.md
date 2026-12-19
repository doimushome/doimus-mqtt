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
| `devices` | JSON array | Device configuration (see below) |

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
