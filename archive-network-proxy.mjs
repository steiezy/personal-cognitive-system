import http from "node:http";
import net from "node:net";
import { Resolver, lookup as dnsLookup } from "node:dns/promises";
import { isPublicAddress, validateUrlSyntax } from "./archive-policy.mjs";

export const MIHOMO_DNS_SERVERS = Object.freeze(["127.0.0.1:1053"]);
export const MIHOMO_UPSTREAM = Object.freeze({ host: "127.0.0.1", port: 7890 });

const ALLOWED_PORTS = Object.freeze(new Set([80, 443]));
const DENIAL_CODES = Object.freeze(new Set([
  "blocked_address", "blocked_hostname", "credentials_url", "invalid_url",
  "unsupported_protocol", "dns_failed", "mihomo_unavailable"
]));
const UPSTREAM_HEADER_LIMIT = 16 * 1024;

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

function targetAuthority(address, port) {
  return `${address.includes(":") ? `[${address}]` : address}:${port}`;
}

function isNoDataError(code) {
  return code === "ENOTFOUND" || code === "ENODATA";
}

async function resolveViaMihomoDns(servers, hostname, timeoutMs) {
  const resolver = new Resolver();
  resolver.setServers(servers);
  let timer = null;
  const query = async () => {
    const records = [];
    const errors = [];
    for (const [method, family] of [["resolve4", 4], ["resolve6", 6]]) {
      try {
        const addresses = await resolver[method](hostname);
        for (const address of addresses ?? []) records.push({ address, family });
      } catch (error) {
        errors.push(error?.code ?? "ERROR");
      }
    }
    if (errors.some(code => !isNoDataError(code))) {
      throw Object.assign(new Error("mihomo_dns_unavailable"), { code: "MIHOMO_UNAVAILABLE" });
    }
    return records;
  };
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { resolver.cancel(); } catch {}
      reject(Object.assign(new Error("mihomo_dns_timeout"), { code: "MIHOMO_UNAVAILABLE" }));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });
  try {
    return await Promise.race([query(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Local restricted HTTP/CONNECT proxy for the platform downloader child.
// Every target is checked against the public-address policy and connected by
// the validated address; loopback, private, link-local and internal names are
// refused before any socket is opened. Optional mihomo mode resolves through a
// fixed loopback DNS server and sends only validated IP:port targets to a
// fixed loopback HTTP CONNECT upstream, with no direct fallback.
export async function createRestrictedProxy({
  lookup = dnsLookup,
  connect = options => net.connect(options),
  timeoutMs = 15000,
  mihomo = null
} = {}) {
  const mihomoConfig = mihomo
    ? {
        dnsServers: Array.isArray(mihomo?.dnsServers) && mihomo.dnsServers.length > 0
          ? mihomo.dnsServers.slice()
          : MIHOMO_DNS_SERVERS,
        upstream: mihomo?.upstream && typeof mihomo.upstream === "object"
          ? { host: String(mihomo.upstream.host ?? MIHOMO_UPSTREAM.host), port: Number(mihomo.upstream.port ?? MIHOMO_UPSTREAM.port) }
          : MIHOMO_UPSTREAM,
        resolve: typeof mihomo?.resolve === "function" ? mihomo.resolve : null,
        connectUpstream: typeof mihomo?.connect === "function"
          ? mihomo.connect
          : options => net.connect(options)
      }
    : null;
  const dnsTimeoutMs = Math.max(1, Math.min(timeoutMs, 5000));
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
    if (mihomoConfig) {
      try {
        records = mihomoConfig.resolve
          ? await mihomoConfig.resolve(checked.host, { all: true, verbatim: true })
          : await resolveViaMihomoDns(mihomoConfig.dnsServers, checked.host, dnsTimeoutMs);
      } catch (error) {
        if (isNoDataError(error?.code)) records = [];
        else return { code: "mihomo_unavailable" };
      }
    } else {
      try {
        records = await lookup(checked.host, { all: true, verbatim: true });
      } catch {
        return { code: "dns_failed" };
      }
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

  function openUpstreamTunnel(target, clientSocket) {
    return new Promise((resolve, reject) => {
      if (clientSocket?.destroyed) {
        reject(Object.assign(new Error("client_closed"), { code: "CLIENT_CLOSED" }));
        return;
      }
      let settled = false;
      let socket = null;
      let timer = null;
      let buffer = Buffer.alloc(0);
      const authority = targetAuthority(target.address, target.port);
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        clientSocket?.removeListener?.("close", onClientClose);
        clientSocket?.removeListener?.("end", onClientClose);
        clientSocket?.removeListener?.("error", onClientClose);
      };
      const fail = code => {
        if (settled) return;
        settled = true;
        cleanup();
        try { socket?.destroy?.(); } catch {}
        reject(Object.assign(new Error(code), { code }));
      };
      const onClientClose = () => fail("CLIENT_CLOSED");
      const succeed = leftover => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.removeListener?.("data", onData);
        socket.removeListener?.("error", onSocketError);
        socket.removeListener?.("close", onSocketClose);
        resolve({ socket, leftover });
      };
      const onSocketError = () => fail("MIHOMO_UNAVAILABLE");
      const onSocketClose = () => fail("MIHOMO_UNAVAILABLE");
      const onData = chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > UPSTREAM_HEADER_LIMIT) {
          fail("MIHOMO_UNAVAILABLE");
          return;
        }
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const header = buffer.subarray(0, end).toString("latin1");
        const statusLine = header.split("\r\n")[0] ?? "";
        if (!/^HTTP\/1\.[01] 200(?:\s|$)/u.test(statusLine)) {
          fail("MIHOMO_UNAVAILABLE");
          return;
        }
        succeed(buffer.subarray(end + 4));
      };
      timer = setTimeout(() => fail("MIHOMO_UNAVAILABLE"), Math.max(1, timeoutMs));
      timer.unref?.();
      clientSocket?.once?.("close", onClientClose);
      clientSocket?.once?.("end", onClientClose);
      clientSocket?.once?.("error", onClientClose);
      try {
        socket = mihomoConfig.connectUpstream({
          host: mihomoConfig.upstream.host,
          port: mihomoConfig.upstream.port
        });
      } catch {
        fail("MIHOMO_UNAVAILABLE");
        return;
      }
      track(socket);
      socket.once?.("error", onSocketError);
      socket.once?.("close", onSocketClose);
      socket.once?.("connect", () => {
        if (settled) return;
        try {
          socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: close\r\n\r\n`);
        } catch {
          fail("MIHOMO_UNAVAILABLE");
        }
      });
      socket.on?.("data", onData);
      if (socket.connecting === false && socket.readyState === "open") {
        try {
          socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: close\r\n\r\n`);
        } catch {
          fail("MIHOMO_UNAVAILABLE");
        }
      }
    });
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
    resolveTarget(authority.host, authority.port).then(async target => {
      if (target.code) {
        denySocket(clientSocket, target.code, target.code === "mihomo_unavailable" ? "502 Bad Gateway" : "403 Forbidden");
        return;
      }
      if (clientSocket.destroyed) return;
      let upstream;
      let leftover = null;
      if (mihomoConfig) {
        try {
          const tunnel = await openUpstreamTunnel(target, clientSocket);
          upstream = tunnel.socket;
          leftover = tunnel.leftover;
        } catch (error) {
          if (error?.code === "CLIENT_CLOSED" || clientSocket.destroyed) {
            try { clientSocket.destroy(); } catch {}
            return;
          }
          denySocket(clientSocket, "mihomo_unavailable", "502 Bad Gateway");
          return;
        }
        if (clientSocket.destroyed) {
          try { upstream.destroy?.(); } catch {}
          return;
        }
        try {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (leftover && leftover.length) clientSocket.write(leftover);
          if (head && head.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        } catch {
          try { clientSocket.destroy(); } catch {}
          try { upstream.destroy?.(); } catch {}
        }
        clientSocket.once?.("error", () => { try { upstream.destroy?.(); } catch {} });
        clientSocket.once?.("close", () => { try { upstream.destroy?.(); } catch {} });
        upstream.once?.("error", () => { try { clientSocket.destroy(); } catch {} });
        upstream.once?.("close", () => { try { clientSocket.destroy(); } catch {} });
        return;
      }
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
    resolveTarget(host, port).then(async target => {
      if (target.code) {
        recordDenial(target.code);
        response.writeHead(target.code === "mihomo_unavailable" ? 502 : 403, { "content-type": "text/plain" }).end();
        return;
      }
      const headers = { ...request.headers, host: url.host, connection: "close" };
      delete headers["proxy-connection"];
      if (mihomoConfig) {
        let tunnel;
        try {
          tunnel = await openUpstreamTunnel(target, request.socket);
        } catch (error) {
          if (error?.code === "CLIENT_CLOSED" || request.socket?.destroyed || response.destroyed) return;
          recordDenial("mihomo_unavailable");
          response.writeHead(502, { "content-type": "text/plain" }).end();
          return;
        }
        if (request.socket?.destroyed || response.destroyed) {
          try { tunnel.socket.destroy(); } catch {}
          return;
        }
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => tunnel.socket;
        const upstreamRequest = http.request({
          method: request.method,
          path: url.pathname + url.search,
          headers,
          agent,
          timeout: Math.max(1, timeoutMs)
        }, upstreamResponse => {
          upstreamResponse.on("error", () => {
            cleanupTunnel();
            try { response.destroy(); } catch {}
          });
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
          upstreamResponse.once("end", () => {
            try { tunnel.socket.destroy(); } catch {}
            agent.destroy();
          });
        });
        const cleanupTunnel = () => {
          try { tunnel.socket.destroy(); } catch {}
          try { upstreamRequest.destroy(); } catch {}
          agent.destroy();
        };
        upstreamRequest.on("timeout", () => {
          cleanupTunnel();
          if (!response.headersSent) response.writeHead(504, { "content-type": "text/plain" });
          response.end();
        });
        upstreamRequest.on("error", () => {
          cleanupTunnel();
          if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
          response.end();
        });
        request.once("aborted", cleanupTunnel);
        response.once("error", cleanupTunnel);
        response.once("close", () => {
          if (!response.writableFinished) cleanupTunnel();
        });
        request.pipe(upstreamRequest);
        return;
      }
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
