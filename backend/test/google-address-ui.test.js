import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

async function addressFixture() {
  let resolveDetails;
  let selected;
  const details = new Promise((resolve) => {
    resolveDetails = resolve;
  });
  const element = () => ({
    children: [],
    dataset: {},
    isConnected: true,
    value: "Public landmark",
    parentElement: { append() {} },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    append(child) {
      this.children.push(child);
    },
    replaceChildren() {
      this.children = [];
    },
  });
  const input = element();
  let currentInput = input;
  const button = element();
  const created = [];
  const prediction = {
    text: { toString: () => "Public landmark" },
    toPlace: () => ({
      fetchFields: () => details,
      location: { lat: () => 6.8567, lng: () => 7.3958 },
      formattedAddress: "Public landmark, Nsukka",
      displayName: "Public landmark",
      id: "fixture-place",
    }),
  };
  const context = {
    googleEnabled: () => true,
    loadGoogle: async () => {},
    google: {
      maps: {
        places: {
          AutocompleteSessionToken: class {},
          AutocompleteSuggestion: {
            fetchAutocompleteSuggestions: async () => ({
              suggestions: [{ placePrediction: prediction }],
            }),
          },
        },
      },
    },
    document: {
      activeElement: null,
      getElementById: () => currentInput,
      querySelector: () => button,
      createElement: () => {
        const node = element();
        created.push(node);
        return node;
      },
    },
    location: { hash: "#service/taxi" },
    queueMicrotask: (callback) => callback(),
    clearTimeout,
    setTimeout,
  };
  const source = readFileSync(
    new URL("../../frontend/google-address.js", import.meta.url),
    "utf8",
  )
    .replace(/^import[^\n]*\n/, "")
    .replaceAll("export ", "");
  runInNewContext(`${source}\nglobalThis.bind = bindGoogleAddress;`, context);
  context.bind({
    inputId: "ride-pickup",
    searchButton: "fixture",
    onSelected: (point) => {
      selected = point;
    },
    onError: (error) => {
      throw error;
    },
  });
  await button.onclick();
  const choosing = created[0].children[0].onclick();
  return {
    choosing,
    resolveDetails,
    replaceInput(value) {
      input.isConnected = false;
      currentInput = { ...input, isConnected: true, value };
    },
    getSelected: () => selected,
  };
}

test("a live refresh does not discard the selected Google place while its details resolve", async () => {
  const fixture = await addressFixture();
  fixture.replaceInput("Public landmark");
  fixture.resolveDetails();
  await fixture.choosing;
  assert.equal(fixture.getSelected().placeId, "fixture-place");
});

test("a late place response cannot overwrite an address the customer has edited", async () => {
  const fixture = await addressFixture();
  fixture.replaceInput("A different destination");
  fixture.resolveDetails();
  await fixture.choosing;
  assert.equal(fixture.getSelected(), undefined);
});
