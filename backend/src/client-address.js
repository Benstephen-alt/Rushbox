// Who is on the other end of a request, accounting for a reverse proxy.
//
// Without RUSHBOX_TRUST_PROXY the socket peer is the client, as on a laptop.
// With RUSHBOX_TRUST_PROXY=loopback the backend sits behind a reverse proxy on
// the same host (nginx, Caddy, …). Every connection then arrives from
// 127.0.0.1, so a loopback peer must NOT count as "this computer": it is an
// internet client, identified by the last X-Forwarded-For hop (the address
// the proxy itself saw) and X-Forwarded-Proto. The proxy must set both.
const loopbacks = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function trustProxyMode(env = process.env) {
  const mode = env.RUSHBOX_TRUST_PROXY || "";
  if (!["", "loopback", "platform"].includes(mode))
    throw new Error('RUSHBOX_TRUST_PROXY must be unset, "loopback" or "platform"');
  return mode;
}

export function clientInfo(request, env = process.env) {
  if (request.rushboxClient) return request.rushboxClient;
  const peer = request.socket?.remoteAddress || "";
  const fromLoopback = loopbacks.has(peer);
  let info;
  if (
    (fromLoopback && trustProxyMode(env) === "loopback") ||
    trustProxyMode(env) === "platform"
  ) {
    const forwarded = String(request.headers["x-forwarded-for"] || "")
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const proto = String(request.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    info = {
      ip: (forwarded.at(-1) || peer).slice(0, 100),
      local: false,
      secure: proto === "https" || Boolean(request.socket?.encrypted),
      proxied: true,
    };
  } else {
    info = {
      ip: peer,
      local: fromLoopback,
      secure: Boolean(request.socket?.encrypted),
      proxied: false,
    };
  }
  request.rushboxClient = info;
  return info;
}
