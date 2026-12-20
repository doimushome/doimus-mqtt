"use strict";

const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const d = require("../discovery.js");

function configPayload(overrides = {}) {
  return {
    ip: "192.168.1.50",
    dn: "Kitchen",
    fn: ["Desk Lamp", "Heater", null, null, null, null, null, null],
    hn: "tasmota-A4CF12",
    mac: "A4CF12ABCDEF",
    md: "Generic",
    ty: 0,
    if: 0,
    cam: 0,
    ofln: "Offline",
    onln: "Online",
    state: ["OFF", "ON", "TOGGLE", "HOLD"],
    sw: "14.1.0",
    t: "tasmota_A4CF12",
    ft: "%prefix%/%topic%/",
    tp: ["cmnd", "stat", "tele"],
    rl: [2, 1, 0, 0, 0, 0, 0, 0],
    swc: [-1, -1, -1, -1, -1, -1, -1, -1],
    swn: [null, null, null, null, null, null, null, null],
    btn: [0, 0, 0, 0],
    so: { "4": 0, "26": 0, "30": 0, "73": 0, "114": 0 },
    lk: 0,
    lt_st: 1,
    bat: 0,
    dslp: 0,
    sho: [],
    ...overrides,
  };
}

function startFakeMqtt() {
  let lastClient = null;
  class FakeClient extends EventEmitter {
    constructor(url, opts) {
      super();
      this.url = url;
      this.opts = opts;
      this.subscribed = [];
      this.published = [];
      this.ended = false;
    }
    subscribe(topic, cb) {
      this.subscribed.push(topic);
      if (cb) cb(null);
    }
    publish(topic, payload, opts, cb) {
      this.published.push({ topic, payload, opts });
      if (cb) cb(null);
    }
    end() {
      this.ended = true;
    }
    emitMessage(topic, payload) {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      this.emit("message", topic, Buffer.from(text));
    }
  }
  const fake = {
    connect(url, opts) {
      lastClient = new FakeClient(url, opts);
      process.nextTick(() => lastClient.emit("connect"));
      return lastClient;
    },
  };
  return { fake, getClient: () => lastClient };
}

function fakeApi() {
  const api = {
    registered: [],
    updates: [],
    logs: [],
    commandHandler: null,
    registerDevice(dev) {
      api.registered.push(dev);
    },
    updateDeviceState(id, state) {
      api.updates.push({ id, state: { ...state } });
    },
    onAction() {},
    onCommand(fn) {
      api.commandHandler = fn;
    },
    log(level, message) {
      api.logs.push({ level, message });
    },
  };
  return api;
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("Tasmota discovery helpers", () => {
  test("parses config and builds typed relay/light devices", () => {
    const info = d.parseTasmotaDiscovery(configPayload());
    assert.ok(info);
    assert.strictEqual(info.mac, "a4cf12abcdef");
    assert.strictEqual(info.topic, "tasmota_A4CF12");
    assert.strictEqual(info.deviceName, "Kitchen");
    assert.strictEqual(info.relays.length, 2);
    assert.deepStrictEqual(info.relays.map((r) => r.kind), ["light", "switch"]);
    assert.strictEqual(info.relays[0].hasBrightness, true);
    assert.strictEqual(info.relays[1].hasBrightness, false);

    const devices = d.buildTasmotaDevices(info);
    const lamp = devices[0];
    assert.strictEqual(lamp.id, "tasmota-a4cf12abcdef-1");
    assert.strictEqual(lamp.name, "Desk Lamp");
    assert.strictEqual(lamp.type, "light");
    assert.deepStrictEqual(lamp.capabilities, ["on", "brightness"]);
    assert.deepStrictEqual(lamp.state, { on: false, brightness: 0 });
    assert.strictEqual(lamp.metadata.icon, "light");

    const heater = devices[1];
    assert.strictEqual(heater.id, "tasmota-a4cf12abcdef-2");
    assert.strictEqual(heater.name, "Heater");
    assert.strictEqual(heater.type, "switch");
    assert.deepStrictEqual(heater.capabilities, ["on"]);
    assert.strictEqual(heater.metadata.icon, "switch");
  });

  test("builds command/state/sensor topics from fullTopic and prefixes", () => {
    const info = d.parseTasmotaDiscovery(configPayload({
      ft: "home/%prefix%/%topic%/",
    }));
    const device = d.buildTasmotaDevices(info)[0].tasmota;
    assert.strictEqual(d.commandTopic(device, "POWER1"), "home/cmnd/tasmota_A4CF12/POWER1");
    assert.deepStrictEqual(d.stateTopics(device), [
      "home/stat/tasmota_A4CF12/RESULT",
      "home/tele/tasmota_A4CF12/STATE",
    ]);
    assert.strictEqual(d.sensorTopic(info), "home/tele/tasmota_A4CF12/SENSOR");
  });

  test("skips shutter channels and handles single-relay friendly names", () => {
    const info = d.parseTasmotaDiscovery(configPayload({
      dn: "Coffee Plug",
      fn: [null, null, null, null, null, null, null, null],
      rl: [1, 0, 0, 0, 0, 0, 0, 0],
      lt_st: 0,
    }));
    assert.strictEqual(info.skippedShutters, 0);
    const devices = d.buildTasmotaDevices(info);
    assert.strictEqual(devices[0].name, "Coffee Plug");
    assert.strictEqual(devices[0].type, "switch");
    assert.deepStrictEqual(devices[0].capabilities, ["on"]);

    const shutter = d.parseTasmotaDiscovery(configPayload({ rl: [3, 1, 0, 0, 0, 0, 0, 0] }));
    assert.strictEqual(shutter.skippedShutters, 1);
    assert.strictEqual(d.buildTasmotaDevices(shutter).length, 1);
  });

  test("extracts power/dimmer updates including legacy POWER key", () => {
    const info = d.parseTasmotaDiscovery(configPayload());
    const lamp = d.buildTasmotaDevices(info)[0].tasmota;
    const heater = d.buildTasmotaDevices(info)[1].tasmota;
    assert.deepStrictEqual(
      d.extractPowerUpdate({ POWER1: "ON", POWER2: "OFF", Dimmer: 55 }, lamp),
      { on: true, brightness: 55 },
    );
    assert.deepStrictEqual(d.extractPowerUpdate({ POWER2: "ON" }, heater), { on: true });
    const single = d.parseTasmotaDiscovery(configPayload({ rl: [1, 0, 0, 0, 0, 0, 0, 0], lt_st: 0 }));
    const plug = d.buildTasmotaDevices(single)[0].tasmota;
    assert.deepStrictEqual(d.extractPowerUpdate({ POWER: "ON" }, plug), { on: true });
  });

  test("extracts sensor readings and chooses the sensor icon", () => {
    const info = d.parseTasmotaDiscovery(configPayload());
    const state = d.extractSensorState({
      Time: "2026-12-20T10:00:00",
      ENERGY: { Total: 12.34, Today: 0.12, Power: 45, Voltage: 230, Current: 0.2 },
      AM2301: { Temperature: 21.5, Humidity: 48 },
    });
    assert.deepStrictEqual(state, {
      power: 45,
      voltage: 230,
      current: 0.2,
      energy: 12.34,
      temperature: 21.5,
      humidity: 48,
    });
    const energySensor = d.sensorDevice(info, state);
    assert.strictEqual(energySensor.id, "tasmota-a4cf12abcdef-sensors");
    assert.strictEqual(energySensor.name, "Kitchen sensors");
    assert.deepStrictEqual(energySensor.capabilities, d.SENSOR_KEYS);
    assert.strictEqual(energySensor.metadata.icon, "energy");

    const tempOnly = d.sensorDevice(info, { temperature: 20 });
    assert.strictEqual(tempOnly.metadata.icon, "thermostat");
  });
});

describe("MQTT plugin Tasmota discovery", () => {
  let env;

  beforeEach(() => {
    env = startFakeMqtt();
  });

  function loadPlugin() {
    const mqttPath = require.resolve("mqtt");
    require.cache[mqttPath] = {
      id: mqttPath,
      filename: mqttPath,
      loaded: true,
      exports: env.fake,
    };
    delete require.cache[require.resolve("../index.js")];
    return require("../index.js");
  }

  test("discovers Tasmota devices, handles state and publishes commands", async () => {
    const plugin = loadPlugin();
    const api = fakeApi();
    await plugin.start({ brokerUrl: "mqtt://broker", discovery: true }, api);
    await tick();
    const client = env.getClient();
    assert.ok(client.subscribed.includes("tasmota/discovery/+/config"));

    client.emitMessage("tasmota/discovery/a4cf12abcdef/config", configPayload());
    await tick();

    const byId = Object.fromEntries(api.registered.map((device) => [device.id, device]));
    assert.strictEqual(byId["tasmota-a4cf12abcdef-1"].type, "light");
    assert.strictEqual(byId["tasmota-a4cf12abcdef-1"].metadata.icon, "light");
    assert.strictEqual(byId["tasmota-a4cf12abcdef-2"].type, "switch");
    assert.ok(client.subscribed.includes("tele/tasmota_A4CF12/STATE"));
    assert.ok(client.subscribed.includes("stat/tasmota_A4CF12/RESULT"));
    assert.ok(client.subscribed.includes("tele/tasmota_A4CF12/SENSOR"));

    client.emitMessage("tele/tasmota_A4CF12/STATE", { POWER1: "ON", POWER2: "OFF", Dimmer: 55 });
    await tick();
    const lampUpdate = api.updates.find((u) => u.id === "tasmota-a4cf12abcdef-1");
    assert.deepStrictEqual(lampUpdate.state, { on: true, brightness: 55 });
    const heaterUpdate = api.updates.find((u) => u.id === "tasmota-a4cf12abcdef-2");
    assert.deepStrictEqual(heaterUpdate.state, { on: false });

    await api.commandHandler("tasmota-a4cf12abcdef-1", "on", false);
    assert.strictEqual(client.published.at(-1).topic, "cmnd/tasmota_A4CF12/POWER1");
    assert.strictEqual(client.published.at(-1).payload, "OFF");
    await api.commandHandler("tasmota-a4cf12abcdef-1", "brightness", 120);
    assert.strictEqual(client.published.at(-1).topic, "cmnd/tasmota_A4CF12/Dimmer");
    assert.strictEqual(client.published.at(-1).payload, "100");
    await api.commandHandler("tasmota-a4cf12abcdef-2", "on", true);
    assert.strictEqual(client.published.at(-1).topic, "cmnd/tasmota_A4CF12/POWER2");
    assert.strictEqual(client.published.at(-1).payload, "ON");

    client.emitMessage("tele/tasmota_A4CF12/SENSOR", {
      ENERGY: { Total: 12.34, Power: 45, Voltage: 230, Current: 0.2 },
      AM2301: { Temperature: 21.5, Humidity: 48 },
    });
    await tick();
    const sensor = api.registered.find((device) => device.id === "tasmota-a4cf12abcdef-sensors");
    assert.ok(sensor);
    assert.strictEqual(sensor.metadata.icon, "energy");
    assert.strictEqual(sensor.state.power, 45);
    assert.strictEqual(sensor.state.energy, 12.34);
    assert.strictEqual(sensor.state.temperature, 21.5);

    client.emitMessage("tele/tasmota_A4CF12/SENSOR", { ENERGY: { Total: 12.5, Power: 60 } });
    await tick();
    const sensorUpdate = api.updates.filter((u) => u.id === "tasmota-a4cf12abcdef-sensors").at(-1);
    assert.strictEqual(sensorUpdate.state.power, 60);
    assert.strictEqual(sensorUpdate.state.energy, 12.5);

    plugin.stop();
    assert.strictEqual(client.ended, true);
  });

  test("keeps manual devices working and skips discovery when disabled", async () => {
    const plugin = loadPlugin();
    const api = fakeApi();
    const devices = JSON.stringify([
      {
        id: "manual-light",
        name: "Manual Light",
        type: "light",
        capabilities: ["on", "brightness"],
        stateTopic: "living/light/state",
        setTopic: "living/light/set",
      },
    ]);
    await plugin.start({ brokerUrl: "mqtt://broker", discovery: false, devices }, api);
    await tick();
    const client = env.getClient();
    assert.ok(api.registered.some((device) => device.id === "manual-light"));
    assert.ok(!client.subscribed.includes("tasmota/discovery/+/config"));
    assert.ok(client.subscribed.includes("living/light/state"));

    client.emitMessage("living/light/state", { on: true, brightness: 70 });
    await tick();
    assert.deepStrictEqual(api.updates.at(-1), {
      id: "manual-light",
      state: { on: true, brightness: 70 },
    });

    await api.commandHandler("manual-light", "on", false);
    assert.strictEqual(client.published.at(-1).topic, "living/light/set");
    assert.strictEqual(client.published.at(-1).payload, '{"on":false}');
    plugin.stop();
  });

  test("refuses to start with no devices and discovery disabled", async () => {
    const plugin = loadPlugin();
    const api = fakeApi();
    await plugin.start({ brokerUrl: "mqtt://broker", discovery: false }, api);
    assert.strictEqual(env.getClient(), null);
    assert.ok(api.logs.some((l) => l.level === "error" && /No devices configured/.test(l.message)));
  });
});
