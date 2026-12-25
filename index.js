const mqtt = require("mqtt");
const discovery = require("./discovery");

let savedApi = null;
let log = null;
let mqttClient = null;
// State topic -> the manual devices that read it. A topic can feed more than
// one device, so the entries are kept in a list.
const subscriptions = new Map();
// Tasmota discovery state: topic -> [{ device, tasmota }] for POWER/Dimmer.
const tasmotaPowerSubs = new Map();
// Tasmota tele/<topic>/SENSOR topic -> discovery info.
const tasmotaSensorSubs = new Map();
// Device id -> { kind: "manual", dev } | { kind: "tasmota", device }
const devicesById = new Map();
// Tasmota mac -> sensor device (created on first SENSOR message).
const tasmotaSensors = new Map();

function tryParse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function applyTemplate(template, key, value) {
  if (!template) return JSON.stringify({ [key]: value });
  let result = template;
  result = result.replace(/%on%/g, value === true || value === 1 || value === "true" ? "true" : "false");
  result = result.replace(/%value%/g, String(value));
  result = result.replace(/%key%/g, key);
  return result;
}

function extractValue(payload, key) {
  if (typeof payload === "object" && payload !== null) {
    return payload[key] ?? (key === "on" ? payload.state ?? payload.power ?? payload.status ?? payload.switch : null);
  }
  const str = String(payload).toLowerCase();
  if (key === "on") {
    if (["1", "true", "on", "yes"].includes(str)) return true;
    if (["0", "false", "off", "no"].includes(str)) return false;
    return null;
  }
  const num = Number(payload);
  return isNaN(num) ? String(payload) : num;
}

function subscribe(topic) {
  if (!mqttClient) return;
  mqttClient.subscribe(topic, (err) => {
    if (err) log("error", `Subscribe error for ${topic}: ${err.message}`);
  });
}

function addTasmotaPowerSub(topic, entry) {
  const list = tasmotaPowerSubs.get(topic) || [];
  if (!list.some((existing) => existing.device.id === entry.device.id)) {
    list.push(entry);
    tasmotaPowerSubs.set(topic, list);
  }
  subscribe(topic);
}

function handleDiscoveryConfig(raw, api) {
  const payload = tryParse(raw);
  const info = discovery.parseTasmotaDiscovery(payload);
  if (!info) {
    log("warn", "Ignoring an unreadable Tasmota discovery config message.");
    return;
  }
  if (info.skippedShutters > 0) {
    log("warn", `Skipping ${info.skippedShutters} shutter channel(s) on ${info.deviceName}`);
  }

  const devices = discovery.buildTasmotaDevices(info);
  for (const device of devices) {
    devicesById.set(device.id, { kind: "tasmota", device });
    api.registerDevice({
      id: device.id,
      name: device.name,
      type: device.type,
      capabilities: device.capabilities,
      state: { ...device.state },
      metadata: device.metadata,
    });
    for (const topic of discovery.stateTopics(device.tasmota)) {
      addTasmotaPowerSub(topic, { device, tasmota: device.tasmota });
    }
    log("info", `Discovered Tasmota ${device.type}: ${device.name}`);
  }

  const sensorTopic = discovery.sensorTopic(info);
  tasmotaSensorSubs.set(sensorTopic, info);
  subscribe(sensorTopic);
  log(
    "info",
    `Tasmota ${info.deviceName}: ${devices.length} channel(s), discovering sensors on ${sensorTopic}`,
  );
}

function handleTasmotaSensor(info, state, api) {
  if (!info || !Object.keys(state).length) return;
  let device = tasmotaSensors.get(info.mac);
  if (!device) {
    // First SENSOR message: keep only the readings this sensor declares.
    const initial = {};
    for (const key of discovery.SENSOR_KEYS) {
      if (state[key] !== undefined) initial[key] = state[key];
    }
    device = discovery.sensorDevice(info, initial);
    tasmotaSensors.set(info.mac, device);
    api.registerDevice({
      id: device.id,
      name: device.name,
      type: device.type,
      capabilities: device.capabilities,
      state: { ...initial },
      metadata: device.metadata,
    });
    log("info", `Discovered Tasmota sensors: ${device.name}`);
    return;
  }
  device.state = { ...device.state, ...state };
  api.updateDeviceState(device.id, state);
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[MQTT] ${msg}`);

    const rawDevices = tryParse(config.devices);
    const manualDevices = Array.isArray(rawDevices) ? rawDevices : [];
    if (config.devices && !Array.isArray(rawDevices)) {
      log("warn", "The devices field is not a JSON array — ignoring it.");
    }
    const discoveryEnabled = config.discovery !== false;

    if (manualDevices.length === 0 && !discoveryEnabled) {
      log("error", "No devices configured and discovery is disabled. Provide a JSON array in the devices field.");
      return;
    }

    const opts = { reconnectPeriod: 5000, connectTimeout: 10000 };
    if (config.username) opts.username = config.username;
    if (config.password) opts.password = config.password;

    try {
      mqttClient = await new Promise((resolve, reject) => {
        const c = mqtt.connect(config.brokerUrl, opts);
        c.on("connect", () => resolve(c));
        c.on("error", (err) => reject(err));
      });
      log("info", `Connected to ${config.brokerUrl}`);
    } catch (err) {
      log("error", `Failed to connect to MQTT broker: ${err.message}`);
      return;
    }

    if (discoveryEnabled) {
      subscribe("tasmota/discovery/+/config");
      log("info", "Listening for Tasmota MQTT discovery messages");
    }

    for (const dev of manualDevices) {
      if (!dev.id) {
        log("warn", "MQTT device is missing an id — skipping it.");
        continue;
      }
      const did = dev.id;
      devicesById.set(did, { kind: "manual", dev });
      const caps = dev.capabilities || ["on"];
      const initialState = {};
      for (const c of caps) initialState[c] = null;

      api.registerDevice({
        id: did,
        name: dev.name || did,
        type: dev.type || "switch",
        capabilities: caps,
        state: initialState,
      });

      if (dev.stateTopic) {
        const topic = dev.stateTopic;
        subscribe(topic);
        const entries = subscriptions.get(topic) || [];
        entries.push(dev);
        subscriptions.set(topic, entries);
        log("info", `Subscribed to ${topic} for ${did}`);
      }
    }

    mqttClient.on("message", (topic, buf) => {
      const raw = buf.toString();

      if (topic.startsWith("tasmota/discovery/") && topic.endsWith("/config")) {
        handleDiscoveryConfig(raw, api);
        return;
      }

      const payload = tryParse(raw) ?? raw;

      const entries = subscriptions.get(topic);
      if (entries) {
        for (const dev of entries) {
          const update = {};
          for (const cap of dev.capabilities) {
            const v = extractValue(payload, cap);
            if (v !== null) update[cap] = v;
          }
          if (Object.keys(update).length > 0) {
            api.updateDeviceState(dev.id, update);
          }
        }
      }

      if (payload && typeof payload === "object") {
        const tasmotaEntries = tasmotaPowerSubs.get(topic);
        if (tasmotaEntries) {
          for (const entry of tasmotaEntries) {
            const update = discovery.extractPowerUpdate(payload, entry.tasmota);
            if (update) {
              entry.device.state = { ...entry.device.state, ...update };
              api.updateDeviceState(entry.device.id, update);
            }
          }
        }

        const sensorInfo = tasmotaSensorSubs.get(topic);
        if (sensorInfo) {
          handleTasmotaSensor(sensorInfo, discovery.extractSensorState(payload), api);
        }
      }
    });

    api.onCommand((deviceId, key, value) => {
      const item = devicesById.get(deviceId);
      if (!item || !mqttClient) return;

      if (item.kind === "manual") {
        const dev = item.dev;
        if (!dev.setTopic) return;
        const template = dev.payloadTemplate;
        const msg = applyTemplate(template, key, value);

        mqttClient.publish(dev.setTopic, msg, { qos: dev.qos || 0 }, (err) => {
          if (err) log("error", `Publish error for ${deviceId}: ${err.message}`);
          else api.updateDeviceState(deviceId, { [key]: value });
        });
        return;
      }

      const device = item.device;
      if (key === "on") {
        const on = Boolean(value);
        const topic = discovery.commandTopic(device.tasmota, `POWER${device.tasmota.relayIndex + 1}`);
        mqttClient.publish(topic, on ? "ON" : "OFF", { qos: 0 }, (err) => {
          if (err) log("error", `Publish error for ${deviceId}: ${err.message}`);
        });
        device.state = { ...device.state, on };
        api.updateDeviceState(deviceId, { on });
      } else if (key === "brightness" && device.tasmota.hasBrightness) {
        const n = Number(value);
        if (!Number.isFinite(n)) return;
        const dimmer = Math.min(100, Math.max(0, Math.round(n)));
        const topic = discovery.commandTopic(device.tasmota, "Dimmer");
        mqttClient.publish(topic, String(dimmer), { qos: 0 }, (err) => {
          if (err) log("error", `Publish error for ${deviceId}: ${err.message}`);
        });
        device.state = { ...device.state, brightness: dimmer };
        api.updateDeviceState(deviceId, { brightness: dimmer });
      }
    });

    log(
      "info",
      `MQTT bridge started with ${manualDevices.length} manual device(s)${discoveryEnabled ? " and Tasmota discovery" : ""}`,
    );
  },

  stop() {
    subscriptions.clear();
    tasmotaPowerSubs.clear();
    tasmotaSensorSubs.clear();
    devicesById.clear();
    tasmotaSensors.clear();
    if (mqttClient) {
      mqttClient.end(true);
      mqttClient = null;
    }
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
