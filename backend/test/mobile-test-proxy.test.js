import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMobileTestProxy,
  mobilePathAllowed,
} from "../../scripts/mobile-test-proxy.mjs";

test("APK downloads stream exact bytes and support safe resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rushbox-apk-test-"));
  const apkPath = join(directory, "fixture.apk");
  await writeFile(apkPath, Buffer.from("0123456789"));
  const proxy = createMobileTestProxy(new URL("http://127.0.0.1:1"), undefined, {
    apkPath,
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const url = `http://127.0.0.1:${proxy.address().port}/downloads/rushbox-android-debug.apk`;
  try {
    const full = await fetch(url);
    assert.equal(await full.text(), "0123456789");
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.headers.get("content-length"), "10");
    for (const [range, expected] of [
      ["bytes=3-5", "345"],
      ["bytes=6-", "6789"],
      ["bytes=-2", "89"],
    ]) {
      const response = await fetch(url, { headers: { Range: range } });
      assert.equal(response.status, 206);
      assert.equal(await response.text(), expected);
    }
    assert.equal((await fetch(url, { headers: { Range: "bytes=90-" } })).status, 416);
    const changed = await fetch(url, {
      headers: { Range: "bytes=3-", "If-Range": '"outdated-file"' },
    });
    assert.equal(changed.status, 200);
    assert.equal(await changed.text(), "0123456789");
  } finally {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
    await unlink(apkPath);
    await rmdir(directory);
  }
});

test("public mobile proxy excludes admin, certificate installer and website", () => {
  for (const path of [
    "/api/admin/login",
    "/api/%61dmin/users",
    "/cert",
    "/",
    "/api/auth/login",
    "/api/../admin",
  ])
    assert.equal(mobilePathAllowed(path), false);
  for (const path of [
    "/api/mobile/auth/login",
    "/api/rides/trip/call-token",
    "/socket.io/?transport=websocket",
    "/downloads/rushbox-android-debug.apk",
  ])
    assert.equal(mobilePathAllowed(path), true);
});

test("public mobile proxy preserves API responses and Socket.IO websocket traffic", async () => {
  const { WebSocketServer, WebSocket } = createRequire(import.meta.url)("ws");
  const origin = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ path: request.url, host: request.headers.host }));
  });
  const sockets = new WebSocketServer({ server: origin });
  sockets.on("connection", (socket) => socket.on("message", (data) => socket.send(data)));
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const proxy = createMobileTestProxy(
    new URL(`http://127.0.0.1:${origin.address().port}`),
  );
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = `http://127.0.0.1:${proxy.address().port}`;
  let client;
  try {
    const response = await fetch(`${address}/api/auth/me`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).path, "/api/auth/me");
    assert.equal((await fetch(`${address}/api/admin/login`)).status, 404);
    const downloadPage = await fetch(address);
    assert.equal(downloadPage.status, 200);
    assert.match(
      await downloadPage.text(),
      /href="\/downloads\/rushbox-android-debug.apk"/,
    );
    assert.equal((await fetch(address, { method: "HEAD" })).status, 200);
    client = new WebSocket(
      address.replace("http:", "ws:") + "/socket.io/?transport=websocket",
    );
    await once(client, "open");
    const message = once(client, "message");
    client.send("socket fixture");
    assert.equal(String((await message)[0]), "socket fixture");
  } finally {
    client?.terminate();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    proxy.closeAllConnections();
    origin.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => proxy.close(resolve)),
      new Promise((resolve) => origin.close(resolve)),
    ]);
  }
});
