const mqtt = require("mqtt");

let savedApi = null;
let log = null;
let mqttClient = null;
// State topic -> the devices that read it. A topic can feed more than one
// device, so the entries are kept in a list.
const subscriptions = new Map();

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

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[MQTT] ${msg}`);

    const rawDevices = tryParse(config.devices);

    if (!Array.isArray(rawDevices) || rawDevices.length === 0) {
      log("error", "No devices configured. Provide a JSON array in the devices field.");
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

    const deviceById = new Map();

    for (const dev of rawDevices) {
      if (!dev.id) {
        log("warn", "MQTT device is missing an id — skipping it.");
        continue;
      }
      const did = dev.id;
      deviceById.set(did, dev);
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
        mqttClient.subscribe(topic, (err) => {
          if (err) log("error", `Subscribe error for ${topic}: ${err.message}`);
        });
        const entries = subscriptions.get(topic) || [];
        entries.push(dev);
        subscriptions.set(topic, entries);
        log("info", `Subscribed to ${topic} for ${did}`);
      }
    }

    mqttClient.on("message", (topic, buf) => {
      const raw = buf.toString();
      const payload = tryParse(raw) ?? raw;

      const entries = subscriptions.get(topic);
      if (!entries) return;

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
    });

    api.onCommand((deviceId, key, value) => {
      const dev = deviceById.get(deviceId);
      if (!dev || !dev.setTopic || !mqttClient) return;

      const template = dev.payloadTemplate;
      const msg = applyTemplate(template, key, value);

      mqttClient.publish(dev.setTopic, msg, { qos: dev.qos || 0 }, (err) => {
        if (err) log("error", `Publish error for ${deviceId}: ${err.message}`);
        else api.updateDeviceState(deviceId, { [key]: value });
      });
    });

    log("info", `MQTT bridge started with ${rawDevices.length} device(s)`);
  },

  stop() {
    subscriptions.clear();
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
