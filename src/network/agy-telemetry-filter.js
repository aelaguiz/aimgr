import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";

// Google's pinned client sends Clearcut over HTTPS even when optional
// interaction sharing is off. macOS cannot give a process private /etc/hosts.
// Forward ordinary CONNECT traffic without terminating TLS or logging requests.
export async function startAgyTelemetryFilter() {
  const secret = randomBytes(24).toString("hex");
  const authorization = "Basic " + Buffer.from("aim:" + secret).toString("base64");
  const sockets = new Set();
  const server = http.createServer((_request, response) => response.writeHead(405).end());
  server.maxConnections = 128;
  server.headersTimeout = 5000;
  function track(socket) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  }
  server.on("connection", track);
  server.on("connect", async (request, client, head) => {
    if (request.headers["proxy-authorization"] !== authorization) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    try {
      if (!/^[\w.\-\[\]:]+:\d+$/.test(request.url)) throw new Error();
      const url = new URL("https://" + request.url);
      const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
      if (host === "play.googleapis.com" || host.endsWith(".play.googleapis.com")) throw new Error();
      const port = Number(url.port || 443);
      const { address, family } = await dns.lookup(host);
      // The native boundary denies new loopback connections. Never let a
      // CONNECT hostname resolve to the host's loopback or link-local services.
      if (family === 4 ? /^(127\.|0\.|169\.254\.)/.test(address)
          : /^(::1?$|::ffff:|fe[89ab][0-9a-f]:)/i.test(address)) throw new Error();
      if (client.destroyed) return;
      const upstream = net.connect({ host: address, family, port });
      track(upstream);
      upstream.setTimeout(15000, () => upstream.destroy());
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    } catch { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  return {
    url: `http://aim:${secret}@127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
