"use strict";

// Pure helpers for Tasmota MQTT discovery. Tasmota publishes its device
// definition on tasmota/discovery/<mac>/config; these helpers turn that
// payload into Doimus devices and decode tele/<topic>/STATE and .../SENSOR.

const SENSOR_KEYS = ["power", "voltage", "current", "energy", "temperature", "humidity"];

function normalizeMac(raw) {
  return String(raw || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function topicTemplate(payload) {
  const full = String(payload?.ft || "%prefix%/%topic%/").trim();
  return full.endsWith("/") ? full : full + "/";
}

function prefixes(payload) {
  const tp = Array.isArray(payload?.tp) ? payload.tp : [];
  return {
    cmnd: String(tp[0] || "cmnd").replace(/\/+$/, ""),
    stat: String(tp[1] || "stat").replace(/\/+$/, ""),
    tele: String(tp[2] || "tele").replace(/\/+$/, ""),
  };
}

function baseTopic(payload, prefix) {
  const topic = String(payload?.t || "").trim();
  if (!topic) return "";
  return topicTemplate(payload)
    .replace(/%prefix%/g, prefix)
    .replace(/%topic%/g, topic);
}

function friendlyName(payload, index) {
  const fn = Array.isArray(payload?.fn) ? payload.fn : [];
  const value = fn[index];
  return typeof value === "string" ? value.trim() : "";
}

function parseTasmotaDiscovery(raw) {
  if (!raw || typeof raw !== "object") return null;
  const mac = normalizeMac(raw.mac);
  const topic = String(raw.t || "").trim();
  if (!mac || !topic) return null;
  const deviceName = String(raw.dn || topic).trim() || topic;
  const relaysRaw = Array.isArray(raw.rl) ? raw.rl : [];
  const lightSubtype = Number(raw.lt_st) || 0;
  const relays = [];
  let skippedShutters = 0;
  relaysRaw.forEach((rawKind, index) => {
    const kind = Number(rawKind) || 0;
    if (kind === 3) {
      skippedShutters++;
      return;
    }
    if (kind !== 1 && kind !== 2) return;
    const name =
      friendlyName(raw, index) ||
      (relaysRaw.filter((v) => Number(v) === 1 || Number(v) === 2).length === 1
        ? deviceName
        : `${deviceName} ${index + 1}`);
    relays.push({
      index,
      kind: kind === 2 ? "light" : "switch",
      name,
      hasBrightness: kind === 2 && lightSubtype > 0,
    });
  });
  return {
    mac,
    topic,
    deviceName,
    fullTopic: topicTemplate(raw),
    prefixes: prefixes(raw),
    relays,
    skippedShutters,
  };
}

function buildTasmotaDevices(discovery) {
  if (!discovery) return [];
  return discovery.relays.map((relay) => {
    const capabilities = relay.hasBrightness ? ["on", "brightness"] : ["on"];
    const state = relay.hasBrightness ? { on: false, brightness: 0 } : { on: false };
    return {
      id: `tasmota-${discovery.mac}-${relay.index + 1}`,
      name: relay.name,
      type: relay.kind,
      capabilities,
      state,
      metadata: { icon: relay.kind === "light" ? "light" : "switch" },
      tasmota: {
        mac: discovery.mac,
        topic: discovery.topic,
        fullTopic: discovery.fullTopic,
        prefixes: discovery.prefixes,
        relayIndex: relay.index,
        hasBrightness: relay.hasBrightness,
      },
    };
  });
}

function commandTopic(tasmota, suffix) {
  const base = tasmota.fullTopic
    .replace(/%prefix%/g, tasmota.prefixes.cmnd)
    .replace(/%topic%/g, tasmota.topic);
  return base + suffix;
}

function stateTopics(tasmota) {
  return ["stat", "tele"].map((prefix) => {
    const base = tasmota.fullTopic
      .replace(/%prefix%/g, prefix === "stat" ? tasmota.prefixes.stat : tasmota.prefixes.tele)
      .replace(/%topic%/g, tasmota.topic);
    return prefix === "stat" ? base + "RESULT" : base + "STATE";
  });
}

function sensorTopic(tasmota) {
  const base = tasmota.fullTopic
    .replace(/%prefix%/g, tasmota.prefixes.tele)
    .replace(/%topic%/g, tasmota.topic);
  return base + "SENSOR";
}

function powerKeyMatches(payload, index) {
  if (!payload || typeof payload !== "object") return undefined;
  const explicit = payload[`POWER${index + 1}`];
  if (explicit !== undefined) return explicit;
  return index === 0 ? payload.POWER : undefined;
}

function isOnValue(value) {
  if (value === true || value === 1) return true;
  const s = String(value ?? "").trim().toUpperCase();
  return s === "ON" || s === "TRUE" || s === "1";
}

function extractPowerUpdate(payload, tasmota) {
  if (!payload || typeof payload !== "object") return null;
  const update = {};
  const power = powerKeyMatches(payload, tasmota.relayIndex);
  if (power !== undefined) update.on = isOnValue(power);
  if (tasmota.hasBrightness && payload.Dimmer !== undefined) {
    const dimmer = Number(payload.Dimmer);
    if (Number.isFinite(dimmer)) update.brightness = Math.min(100, Math.max(0, dimmer));
  }
  return Object.keys(update).length ? update : null;
}

function extractSensorState(payload) {
  if (!payload || typeof payload !== "object") return {};
  const state = {};
  const energy = payload.ENERGY;
  if (energy && typeof energy === "object") {
    const power = Number(energy.Power);
    const voltage = Number(energy.Voltage);
    const current = Number(energy.Current);
    const total = energy.Total !== undefined ? Number(energy.Total) : Number(energy.Today);
    if (Number.isFinite(power)) state.power = power;
    if (Number.isFinite(voltage)) state.voltage = voltage;
    if (Number.isFinite(current)) state.current = current;
    if (energy.Total !== undefined || energy.Today !== undefined) {
      if (Number.isFinite(total)) state.energy = total;
    }
  }
  for (const [key, value] of Object.entries(payload)) {
    if (key === "ENERGY" || key === "Time" || !value || typeof value !== "object") continue;
    const temp = Number(value.Temperature);
    const humidity = Number(value.Humidity);
    if (state.temperature === undefined && Number.isFinite(temp)) state.temperature = temp;
    if (state.humidity === undefined && Number.isFinite(humidity)) state.humidity = humidity;
  }
  return state;
}

function sensorIcon(state) {
  if (state.power !== undefined || state.energy !== undefined) return "energy";
  if (state.temperature !== undefined || state.humidity !== undefined) return "thermostat";
  return "sensor";
}

function sensorDevice(discovery, state = {}) {
  return {
    id: `tasmota-${discovery.mac}-sensors`,
    name: `${discovery.deviceName} sensors`,
    type: "sensor",
    capabilities: SENSOR_KEYS.slice(),
    state: { ...state },
    metadata: { icon: sensorIcon(state) },
  };
}

module.exports = {
  SENSOR_KEYS,
  parseTasmotaDiscovery,
  buildTasmotaDevices,
  commandTopic,
  stateTopics,
  sensorTopic,
  extractPowerUpdate,
  extractSensorState,
  sensorDevice,
};
