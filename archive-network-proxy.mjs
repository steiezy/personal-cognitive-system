import http from "node:http";
import net from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { isPublicAddress, validateUrlSyntax } from "./archive-policy.mjs";

const ALLOWED_PORTS = Object.freeze(new Set([80, 443]));
const DENIAL_CODES = Object.freeze(new Set([
  "blocked_address", "blocked_hostname", "credentials_url", "invalid_url",
  "unsupported_protocol", "dns_failed"
]));

function denialCode(code) {
  return DENIAL_CODES.has(code) ? code : "blocked_address";
}

function parseAuthority(authority) {
  const raw = String(authority ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return null;
    const host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (!host || !rest.startsWith(":")) return null;
    const portText = rest.slice(1);
    if (!/^\d{1,5}$/u.test(portText)) return null;
    const port = Number(portText);
    return Number.isInteger(port) ? { host, port } : null;
  }
  const index = raw.lastIndexOf(":");
  if (index <= 0) return null;
  const host = raw.slice(0, index);
  const portText = raw.slice(index + 1);
  if (!host || host.includes(":") || !/^\d{1,5}$/u.test(portText)) return null;
  const port = Number(portText);
  return Number.isInteger(port) ? { host, port } : null;
}

// Local restricted HTTP/CONNECT proxy for the platform downloader child.
// Every target is checked against the public-address policy and connected by
// the validated address; loopback, private, link-local and internal names are
// refused before any socket is opened.
export async function createRestrictedProxy({
  lookup = dnsLookup,
  connect = options => net.connect(options),
  timeoutMs = 15000
} = {}) {
  const denials = [];
  const sockets = new Set();
  const track = socket => {
    if (!socket || typeof socket.once !== "function") return socket;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const recordDenial = code => {
    denials.push(denialCode(code));
  };
  const denySocket = (socket, code, status = "403 Forbidden") => {
    recordDenial(code);
    try { socket?.end?.(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
  };

  async function resolveTarget(hostname, port) {
    if (!ALLOWED_PORTS.has(port)) return { code: "blocked_address" };
    const host = String(hostname ?? "").trim().toLowerCase().replace(/\.$/u, "");
    if (!host || host.length > 253) return { code: "invalid_url" };
    const authority = host.includes(":") ? `[${host}]` : host;
    const checked = validateUrlSyntax(`https://${authority}${port === 443 ? "" : ":" + port}/`);
    if (!checked.ok) return { code: checked.code };
    if (checked.hostKind === "ipv4" || checked.hostKind === "ipv6") {
      if (!isPublicAddress(checked.host)) return { code: "blocked_address" };
      return {
        address: checked.host,
        family: checked.hostKind === "ipv6" ? 6 : 4,
        host: checked.host,
        port
      };
    }
    let records;
    try {
      records = await lookup(checked.host, { all: true, verbatim: true });
    } catch {
      return { code: "dns_failed" };
    }
    const list = Array.isArray(records) ? records : records ? [records] : [];
    if (!list.length) return { code: "dns_failed" };
    for (const record of list) {
      const address = record?.address;
      if (typeof address !== "string" || !isPublicAddress(address)) return { code: "blocked_address" };
      const family = record?.family ?? (address.includes(":") ? 6 : 4);
      if (family !== 4 && family !== 6) return { code: "blocked_address" };
    }
    const first = list[0];
    return {
      address: first.address,
      family: first.family ?? (first.address.includes(":") ? 6 : 4),
      host: checked.host,
      port
    };
  }

  const server = http.createServer();
  server.on("connection", track);

  server.on("connect", (request, clientSocket, head) => {
    track(clientSocket);
    const authority = parseAuthority(request.url);
    if (!authority) {
      denySocket(clientSocket, "invalid_url");
      return;
    }
    resolveTarget(authority.host, authority.port).then(target => {
      if (target.code) {
        denySocket(clientSocket, target.code);
        return;
      }
      if (clientSocket.destroyed) return;
      let upstream;
      try {
        upstream = connect({ host: target.address, port: target.port, family: target.family });
      } catch {
        denySocket(clientSocket, "blocked_address", "502 Bad Gateway");
        return;
      }
      track(upstream);
      let established = false;
      let connectTimer = null;
      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      const failBeforeConnect = () => {
        clearConnectTimer();
        if (clientSocket.destroyed) return;
        if (!established) denySocket(clientSocket, "blocked_address", "502 Bad Gateway");
        else {
          try { clientSocket.destroy(); } catch {}
          try { upstream.destroy?.(); } catch {}
        }
      };
      connectTimer = setTimeout(() => {
        try { upstream.destroy?.(); } catch {}
        failBeforeConnect();
      }, Math.max(1, timeoutMs));
      connectTimer.unref?.();
      upstream.once?.("error", failBeforeConnect);
      upstream.once?.("close", () => {
        clearConnectTimer();
        if (established) {
          try { clientSocket.destroy(); } catch {}
        }
      });
      clientSocket.once?.("error", () => {
        clearConnectTimer();
        try { upstream.destroy?.(); } catch {}
      });
      clientSocket.once?.("close", () => {
        clearConnectTimer();
        try { upstream.destroy?.(); } catch {}
      });
      const onConnected = () => {
        if (established) return;
        established = true;
        clearConnectTimer();
        try {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        } catch {
          try { clientSocket.destroy(); } catch {}
          try { upstream.destroy?.(); } catch {}
        }
      };
      if (upstream.connecting === false && upstream.readyState === "open") onConnected();
      else upstream.once?.("connect", onConnected);
    }).catch(() => denySocket(clientSocket, "blocked_address", "502 Bad Gateway"));
  });

  server.on("request", (request, response) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      response.writeHead(400, { "content-type": "text/plain" }).end();
      return;
    }
    if (url.protocol !== "http:") {
      recordDenial("unsupported_protocol");
      response.writeHead(403, { "content-type": "text/plain" }).end();
      return;
    }
    if (url.username || url.password) {
      recordDenial("credentials_url");
      response.writeHead(403, { "content-type": "text/plain" }).end();
      return;
    }
    const host = url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const port = url.port ? Number(url.port) : 80;
    resolveTarget(host, port).then(target => {
      if (target.code) {
        recordDenial(target.code);
        response.writeHead(403, { "content-type": "text/plain" }).end();
        return;
      }
      const headers = { ...request.headers, host: url.host, connection: "close" };
      delete headers["proxy-connection"];
      const upstreamRequest = http.request({
        host: target.address,
        port: target.port,
        family: target.family,
        method: request.method,
        path: url.pathname + url.search,
        headers,
        timeout: Math.max(1, timeoutMs)
      }, upstreamResponse => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      });
      upstreamRequest.on("timeout", () => upstreamRequest.destroy());
      upstreamRequest.on("error", () => {
        if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
        response.end();
      });
      request.pipe(upstreamRequest);
    }).catch(() => {
      response.writeHead(403, { "content-type": "text/plain" }).end();
    });
  });

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  }).catch(error => {
    try { server.close(); } catch {}
    throw error;
  });
  const address = server.address();
  if (!address || typeof address !== "object" || !address.port) {
    try { server.close(); } catch {}
    throw new Error("proxy_address_unavailable");
  }
  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    denials: () => denials.slice(),
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        try { socket.destroy?.(); } catch {}
      }
      sockets.clear();
      await new Promise(resolve => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    }
  };
}
