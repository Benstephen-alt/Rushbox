import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function client(fetch, overrides = {}) {
  const intervals = new Map();
  const events = new Map();
  const context = {
    fetch,
    Date,
    setInterval: (callback, milliseconds) => intervals.set(milliseconds, callback),
    document: {
      hidden: false,
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: (name, callback) => events.set(name, callback),
    },
    window: { addEventListener() {} },
    ...overrides,
  };
  const source = readFileSync(
    new URL("../../frontend/ride-live.js", import.meta.url),
    "utf8",
  ).replaceAll("export ", "");
  runInNewContext(
    `${source}\nglobalThis.api = {
    connectRideLive, disconnectRideLive, refreshRideData, getRideData,
    receiveSnapshot, offerNow, sendRideMessage,
    startRideCall, endRideCall, getVoiceState, setCallMuted, switchCallOutput
  };`,
    context,
  );
  return { ...context.api, intervals, events, document: context.document };
}

test("ride offers recover over HTTP when the socket is unavailable", async () => {
  let requests = 0;
  const app = client(async () => ({
    ok: true,
    json: async () => ({ rides: [{ id: `snapshot-${++requests}` }] }),
  }));
  await app.connectRideLive(
    { id: "fixture", role: "customer" },
    () => {},
    () => {},
  );
  await app.intervals.get(3000)();
  assert.equal(app.getRideData().rides[0].id, "snapshot-2");
  app.document.hidden = true;
  await app.intervals.get(3000)();
  assert.equal(requests, 2);
  app.disconnectRideLive();
  app.document.hidden = false;
  await app.intervals.get(3000)();
  assert.equal(requests, 2);
});

test("an older HTTP response cannot overwrite a newer socket offer", async () => {
  let finish;
  const app = client(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const request = app.refreshRideData();
  app.receiveSnapshot({ rides: [{ id: "new-offer" }] });
  finish({ ok: true, json: async () => ({ rides: [] }) });
  await request;
  assert.equal(app.getRideData().rides[0].id, "new-offer");
});

test("offer deadlines use server time even when the phone clock differs", () => {
  const app = client(() => {});
  const serverTime = Date.now() - 120000;
  app.receiveSnapshot({ rides: [], serverTime });
  assert.ok(Math.abs(app.offerNow() - serverTime) < 1000);
});

test("chat sends through the authenticated HTTP endpoint without a socket", async () => {
  let sent;
  const app = client(async (url, options) => {
    sent = { url, ...JSON.parse(options.body) };
    return { ok: true, json: async () => ({ id: "message-fixture" }) };
  });
  const result = await app.sendRideMessage({
    rideId: "trip-fixture",
    body: "At pickup",
    requestId: "once",
  });
  assert.equal(sent.url, "/api/rides/message");
  assert.equal(sent.requestId, "once");
  assert.equal(result.id, "message-fixture");
});

test("call UI tracks connecting, active, mute, output, and ended states without microphone access in tests", async () => {
  let activeRoom;
  const microphone = [];
  const outputs = [];
  const events = [];
  class FakeRoom {
    constructor() {
      activeRoom = this;
      this.handlers = {};
      this.remoteParticipants = new Map();
      this.localParticipant = {
        setMicrophoneEnabled: async (value) => microphone.push(value),
      };
    }
    on(event, callback) {
      this.handlers[event] = callback;
    }
    async startAudio() {}
    async connect() {}
    async disconnect() {
      this.handlers.disconnected?.();
    }
    async switchActiveDevice(kind, id) {
      outputs.push({ kind, id });
      return true;
    }
  }
  const library = {
    Room: FakeRoom,
    RoomEvent: {
      TrackSubscribed: "track",
      Disconnected: "disconnected",
      ParticipantConnected: "connected",
      ParticipantDisconnected: "left",
    },
  };
  const app = client(
    async () => ({
      ok: true,
      json: async () => ({ url: "wss://fixture.invalid", token: "fixture-token" }),
    }),
    {
      window: {
        isSecureContext: true,
        LivekitClient: library,
        addEventListener() {},
        dispatchEvent: (event) => events.push(event.type),
      },
      LivekitClient: library,
      HTMLMediaElement: { prototype: { setSinkId() {} } },
      navigator: {
        mediaDevices: {
          enumerateDevices: async () => [
            { kind: "audiooutput", deviceId: "default" },
            { kind: "audiooutput", deviceId: "headphones" },
          ],
        },
      },
      CustomEvent: class {
        constructor(type) {
          this.type = type;
        }
      },
    },
  );
  await app.startRideCall("ride-fixture");
  assert.match(app.getVoiceState().status, /Waiting/);
  assert.equal(app.getVoiceState().id, "ride-fixture");
  activeRoom.remoteParticipants.set("peer", {});
  activeRoom.handlers.connected();
  assert.equal(app.getVoiceState().status, "Voice call connected");
  assert.ok(app.getVoiceState().startedAt);
  await app.setCallMuted(true);
  assert.equal(microphone.at(-1), false);
  assert.equal(app.getVoiceState().muted, true);
  await app.switchCallOutput();
  assert.equal(outputs[0].id, "headphones");
  await app.endRideCall();
  assert.equal(app.getVoiceState().status, "Call ended");
  assert.equal(app.getVoiceState().startedAt, null);
  assert.ok(events.includes("rushbox:voice"));
});
