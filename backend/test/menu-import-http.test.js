import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialState } from "../src/domain.js";
import { prepareMenuImport } from "../src/menu-import.js";
import { totp } from "../src/admin-security.js";
const source = JSON.parse(
  readFileSync(new URL("./fixtures/extracted-menu.json", import.meta.url), "utf8"),
);
const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=";
test(
  "admin import review, draft editing, guarded publication and customer portion checkout use existing APIs",
  { timeout: 25000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-menu-api-"));
    const imported = prepareMenuImport(initialState(), source).state;
    await writeFile(join(directory, "state.json"), JSON.stringify(imported));
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/server.js", import.meta.url))],
      {
        env: {
          ...process.env,
          PORT: "0",
          NODE_ENV: "test",
          ADMIN_ORIGIN: "http://127.0.0.1:3200",
          RUSHBOX_DATA_DIRECTORY: directory,
          RUSHBOX_DEMO_PASSWORD: "Menu-test!2026",
          TERMII_MODE: "mock",
          PAYMENTS_MODE: "mock",
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const base = await new Promise((resolve, reject) => {
        let text = "";
        const timer = setTimeout(() => reject(Error("Test backend start timeout")), 8000);
        child.stdout.on("data", (chunk) => {
          text += chunk;
          const url = text.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url) {
            clearTimeout(timer);
            resolve(url);
          }
        });
        child.on("error", reject);
      });
      async function request(path, body, session) {
        return fetch(base + path, {
          method: body ? "POST" : "GET",
          headers: {
            ...(path.startsWith("/api/admin/")
              ? { Origin: "http://127.0.0.1:3200" }
              : {}),
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      }
      assert.equal((await request("/api/admin/vendors/import-review")).status, 401);
      const challenge = await (
        await request("/api/admin/login", {
          phone: "08010000002",
          password: "Menu-test!2026",
        })
      ).json();
      const verified = await request("/api/admin/verify", {
        challenge: challenge.challenge,
        code: totp(challenge.secret),
      });
      const session = {
        ...(await verified.json()),
        cookie: verified.headers.get("set-cookie").split(";")[0],
      };
      const review = await (
        await request("/api/admin/vendors/import-review", null, session)
      ).json();
      assert.equal(review.restaurantsImported, 9);
      assert.equal(review.productsImported, 263);
      const login = await request("/api/mobile/auth/login", {
        phone: "08010000001",
        password: "Menu-test!2026",
        deviceId: "menu_http_customer_installation",
      });
      assert.equal(login.status, 200);
      const credentials = await login.json();
      const customerState = async () =>
        (
          await fetch(base + "/api/state", {
            headers: { Authorization: "Bearer " + credentials.accessToken },
          })
        ).json();
      assert.equal((await customerState()).vendors.length, 3);
      const vendor = review.restaurants.find((v) => v.name === "Cheesybite Pizza");
      const body = {
        id: vendor.id,
        name: vendor.name,
        category: vendor.category,
        address: "",
        eta: null,
        status: "DRAFT",
        active: false,
        description: "Admin description saved before logo upload",
      };
      const draft = await request("/api/admin/vendors/save", body, session);
      assert.equal(draft.status, 200);
      assert.equal((await draft.json()).description, body.description);
      assert.equal(
        (
          await request(
            "/api/admin/vendors/save",
            { ...body, status: "PUBLISHED", eta: 20, active: true },
            session,
          )
        ).status,
        400,
      );
      const published = await request(
        "/api/admin/vendors/save",
        {
          ...body,
          status: "PUBLISHED",
          eta: 20,
          active: true,
          address: "55 Orba Road, Nsukka",
          location: { latitude: 6.846, longitude: 7.418 },
          profileImage: image,
        },
        session,
      );
      assert.equal(published.status, 200);
      const visible = (await customerState()).vendors.find((v) => v.id === vendor.id);
      assert.ok(visible);
      const pizza = visible.items.find((p) => p.name === "Chicken Tikka");
      assert.equal(pizza.variations.length, 3);
      const quote = await fetch(base + "/api/quote", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + credentials.accessToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          items: [
            {
              productId: pizza.id,
              variationId: pizza.variations[2].id,
              quantity: 2,
              unitPrice: 1,
            },
          ],
        }),
      });
      assert.equal(quote.status, 200);
      assert.equal((await quote.json()).subtotal, 33000);
      const archived = await request(
        "/api/admin/vendors/product-archive",
        { vendorId: vendor.id, id: pizza.id },
        session,
      );
      assert.equal(archived.status, 200);
      assert.ok(
        !(await customerState()).vendors
          .find((v) => v.id === vendor.id)
          .items.some((p) => p.id === pizza.id),
      );
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
