import test from "node:test";
import assert from "node:assert/strict";
import { mobileAutocomplete, mobilePlaceDetails } from "../src/mobile-places.js";

test("legacy 48-character mobile search tokens normalize to one valid Google session", async (t) => {
  const previous = process.env.GOOGLE_PLACES_SERVER_KEY;
  process.env.GOOGLE_PLACES_SERVER_KEY = "fixture-server-key";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_PLACES_SERVER_KEY;
    else process.env.GOOGLE_PLACES_SERVER_KEY = previous;
  });
  const tokens = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    tokens.push(
      options.method === "POST"
        ? JSON.parse(options.body).sessionToken
        : new URL(url).searchParams.get("sessionToken"),
    );
    return {
      ok: true,
      json: async () =>
        options.method === "POST"
          ? {
              suggestions: [
                {
                  placePrediction: { placeId: "ChIJ_fixture", text: { text: "Fixture" } },
                },
              ],
            }
          : { id: "ChIJ_fixture", location: { latitude: 6.84, longitude: 7.41 } },
    };
  });
  const token = "a".repeat(48);
  await mobileAutocomplete({ query: "ikpa", sessionToken: token });
  await mobileAutocomplete({ query: "ikpa road", sessionToken: token });
  await mobilePlaceDetails({ placeId: "ChIJ_fixture", sessionToken: token });
  assert.equal(new Set(tokens).size, 1);
  assert.equal(tokens[0].length, 32);
  assert.notEqual(tokens[0], token);
  await mobileAutocomplete({ query: "ikpa", sessionToken: "b".repeat(48) });
  assert.notEqual(tokens[3], tokens[0]);
});

test("Places IP restriction failures identify the server configuration without leaking keys", async (t) => {
  const previous = process.env.GOOGLE_PLACES_SERVER_KEY;
  process.env.GOOGLE_PLACES_SERVER_KEY = "fixture-private-key";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_PLACES_SERVER_KEY;
    else process.env.GOOGLE_PLACES_SERVER_KEY = previous;
  });
  const logs = [];
  t.mock.method(console, "error", (...values) => logs.push(values));
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 403,
    json: async () => ({
      error: {
        message: "fixture-private-key",
        details: [{ reason: "API_KEY_IP_ADDRESS_BLOCKED" }],
      },
    }),
  }));
  await assert.rejects(
    mobileAutocomplete({ query: "Fixture", sessionToken: "fixture-session-token-123" }),
    (error) =>
      error.message.includes("allowed server IP") &&
      !error.message.includes("fixture-private-key"),
  );
  assert(!JSON.stringify(logs).includes("fixture-private-key"));
});

test("native Places uses one session token, restricted field masks and a server-only key", async (t) => {
  const previous = process.env.GOOGLE_PLACES_SERVER_KEY;
  process.env.GOOGLE_PLACES_SERVER_KEY = "fixture-server-only";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_PLACES_SERVER_KEY;
    else process.env.GOOGLE_PLACES_SERVER_KEY = previous;
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), ...options });
    return {
      ok: true,
      json: async () =>
        String(url).includes("autocomplete")
          ? {
              suggestions: [
                {
                  placePrediction: {
                    placeId: "ChIJ_fixture",
                    text: { text: "Fixture address" },
                  },
                },
              ],
            }
          : {
              id: "ChIJ_fixture",
              formattedAddress: "Fixture address",
              location: { latitude: 6.45, longitude: 3.47 },
            },
    };
  });
  const token = "fixture-session-token-123";
  const predictions = await mobileAutocomplete({ query: "Fixture", sessionToken: token });
  assert.deepEqual(predictions, {
    predictions: [{ placeId: "ChIJ_fixture", label: "Fixture address" }],
  });
  const point = await mobilePlaceDetails({
    placeId: "ChIJ_fixture",
    sessionToken: token,
  });
  assert.equal(point.latitude, 6.45);
  assert.equal(JSON.parse(calls[0].body).sessionToken, token);
  assert.equal(new URL(calls[1].url).searchParams.get("sessionToken"), token);
  assert.equal(calls[1].headers["X-Goog-FieldMask"], "id,formattedAddress,location");
  assert.equal(calls[0].headers["X-Goog-Api-Key"], "fixture-server-only");
  assert(!JSON.stringify(point).includes("fixture-server-only"));
  await assert.rejects(mobileAutocomplete({ query: "x", sessionToken: token }));
  await assert.rejects(mobilePlaceDetails({ placeId: "../escape", sessionToken: token }));
  assert.equal(calls.length, 2);
});

test("Google failures expose a safe configuration message, never provider secrets", async (t) => {
  const previous = process.env.GOOGLE_PLACES_SERVER_KEY;
  process.env.GOOGLE_PLACES_SERVER_KEY = "fixture-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_PLACES_SERVER_KEY;
    else process.env.GOOGLE_PLACES_SERVER_KEY = previous;
  });
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: "fixture-secret" }),
  }));
  await assert.rejects(
    mobileAutocomplete({
      query: "Fixture address",
      sessionToken: "fixture-session-token-123",
    }),
    (error) => error.message.includes("403") && !error.message.includes("fixture-secret"),
  );
});
