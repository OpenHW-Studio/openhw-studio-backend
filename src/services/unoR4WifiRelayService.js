/**
 * unoR4WifiRelayService.js — WebSocket TCP relay for browser WiFiServer.
 *
 * Browsers cannot listen on TCP sockets, so a guest WiFiServer (engine
 * modem BEGINSERVER -> gateway serverListen) cannot be reached from
 * outside the page. This relay bridges one browser WebSocket to one
 * real TCP listener in this Node process: a local/remote TCP client
 * connects to the bound port, the browser guest accepts it through
 * the modem, and bytes flow guest <-> relay <-> TCP client.
 *
 * Endpoint: GET upgrade on /api/uno-r4-wifi-relay/ws
 * (registered exactly like liveSimulationService.registerLiveSimulationWebSocket:
 * ws WebSocketServer({noServer:true}) + handleUpgrade on the http server).
 *
 * AUTH (same posture as /api/live-simulations/ws):
 *   - If JWT_SECRET is configured (production), the upgrade MUST carry
 *     a valid JWT via ?token=..., Authorization: Bearer ..., or the
 *     `jwt` cookie — the same three sources resolveSocketUser() accepts
 *     in liveSimulationService.js. Only the signature/expiry is verified
 *     here (no DB lookup): the relay owns no per-user resources, and
 *     skipping the User lookup keeps it working in the backend's
 *     degraded (no-DB) mode. Invalid/missing token -> 401 and the
 *     socket is destroyed, mirroring live-simulations.
 *   - If JWT_SECRET is NOT configured there is nothing to verify
 *     against; the relay then accepts upgrades only from a loopback
 *     peer (127.0.0.1/::1), which is the standalone-harness/degraded
 *     posture. Non-loopback upgrades are rejected 401.
 *   Browser note: the FE gateway runs in a Web Worker (no localStorage),
 *   so in production it relies on the `jwt` cookie the backend sets on
 *   sign-in being sent on the same-site WS handshake, plus a ?token=
 *   when one is readable. See FetchGateway in uno-r4-runner.ts.
 *
 * PROTOCOL (JSON text frames, one listen socket per WS connection):
 *   client -> relay  {op:'listen', port}
 *                      port 0/absent = ephemeral. If the requested port
 *                      is busy, the relay falls back to ephemeral and
 *                      reports the ACTUAL bound port.
 *   relay -> client  {op:'listening', port:<actualBoundPort>}
 *   relay -> client  {op:'error', message}
 *   relay -> client  {op:'accept', clientId}
 *                      a TCP client connected. clientId is a per-WS
 *                      incrementing integer starting at 1. Data for a
 *                      client may already be buffered by the relay
 *                      before the browser polls accept; frames stay
 *                      in TCP order on the WS after the accept frame.
 *   client -> relay  {op:'send', clientId, dataB64}
 *                      raw bytes base64. Clients MUST chunk at
 *                      <=16 KiB (16384 bytes) per frame; the relay
 *                      forwards frames as-is to the TCP socket.
 *   relay -> client  {op:'data', clientId, dataB64}
 *                      TCP bytes, re-chunked by the relay to <=16 KiB.
 *   client -> relay  {op:'close', clientId}
 *                      destroy that TCP client socket. Not echoed.
 *   relay -> client  {op:'close', clientId}
 *                      the TCP client ended/errored. Buffered data
 *                      already sent stays valid on the WS stream.
 *   client -> relay  {op:'stopListen'}
 *                      close the listener only; already-accepted
 *                      client sockets stay up until close/WS close.
 *                      The WS may listen again afterwards.
 *
 * LIMITS: max 16 simultaneous TCP clients per WS (further connects
 * are destroyed, mirroring NodeGateway's pending<16 rule); one listen
 * socket per WS (a second listen while listening -> error frame).
 * Cleanup: WS close/error destroys the listener and every client
 * socket. node:net only — no new deps (ws is already used).
 */
import net from "node:net";
import jwt from "jsonwebtoken";

export const UNO_R4_RELAY_WS_PATH = "/api/uno-r4-wifi-relay/ws";
export const UNO_R4_RELAY_MAX_CLIENTS = 16;
export const UNO_R4_RELAY_MAX_CHUNK_BYTES = 16 * 1024;

const sendJson = (socket, payload) => {
  try {
    if (socket?.readyState === 1) {
      socket.send(JSON.stringify(payload));
    }
  } catch (error) {
    console.warn("[unoR4Relay] Failed to send WS payload:", error?.message || error);
  }
};

const parseCookieToken = (cookieHeader = "") => {
  if (!cookieHeader) return null;
  const jwtCookie = cookieHeader
    .split(";")
    .find((cookie) => cookie.trim().startsWith("jwt="));
  return jwtCookie ? jwtCookie.trim().slice("jwt=".length) || null : null;
};

const isLoopbackAddress = (address = "") =>
  address === "127.0.0.1" ||
  address === "::1" ||
  address === "::ffff:127.0.0.1" ||
  address.startsWith("127.");

/**
 * AuthN for the relay upgrade, following liveSimulationService's
 * resolveSocketUser token sources (?token / Bearer / jwt cookie) but
 * verifying the JWT signature only (see header). Returns a decoded
 * identity or throws an Error with .status (401) like live-simulations.
 * JWT_SECRET unset -> loopback-only degraded posture (see header).
 */
const resolveRelayUser = (request) => {
  const url = new URL(request.url, "http://localhost");
  const queryToken = url.searchParams.get("token");
  const authHeader = request.headers.authorization || "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.split(" ")[1]
    : null;
  const cookieToken = parseCookieToken(request.headers.cookie || "");
  const token = queryToken || bearerToken || cookieToken;

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    const remote = request.socket?.remoteAddress || "";
    if (isLoopbackAddress(remote)) {
      return { id: token ? "loopback-token" : "loopback", degraded: true };
    }
    const error = new Error("Unauthorized: relay requires JWT_SECRET for non-loopback upgrades");
    error.status = 401;
    throw error;
  }

  if (!token) {
    const error = new Error("Unauthorized: No token provided");
    error.status = 401;
    throw error;
  }
  try {
    const decoded = jwt.verify(token, secret);
    return { id: String(decoded.id || decoded.sub || ""), degraded: false };
  } catch (cause) {
    const error = new Error(`Unauthorized: ${cause?.message || "invalid token"}`);
    error.status = 401;
    throw error;
  }
};

export async function registerUnoR4WifiRelayWebSocket(httpServer) {
  try {
    const wsModule = await import("ws");
    const WebSocketServer = wsModule.WebSocketServer || wsModule.default?.WebSocketServer;
    if (!WebSocketServer) {
      throw new Error("ws module missing WebSocketServer export");
    }

    const relayWss = new WebSocketServer({ noServer: true });

    httpServer.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname !== UNO_R4_RELAY_WS_PATH) {
        return;
      }

      // AuthN is synchronous here (JWT signature verify, no DB await),
      // so it runs BEFORE handleUpgrade: a rejected upgrade gets a real
      // HTTP 401 and is never upgraded. (Live-simulations must await a
      // DB user lookup, so it upgrades first and destroys on failure;
      // the relay deliberately avoids that brief-open window.)
      let user;
      try {
        user = resolveRelayUser(request);
      } catch (error) {
        const status = error?.status || 401;
        try {
          socket.write(
            `HTTP/1.1 ${status} ${error?.message || "Unauthorized"}\r\nConnection: close\r\n\r\n`,
          );
        } catch (_) {
          /* ignore */
        }
        try {
          socket.destroy();
        } catch (_) {
          /* ignore */
        }
        return;
      }
      relayWss.handleUpgrade(request, socket, head, (ws) => {
        ws.relayMeta = { userId: user.id, degraded: user.degraded };
        relayWss.emit("connection", ws, request);
      });
    });

    relayWss.on("connection", (ws) => {
      let listener = null; // net.Server | null (one per WS)
      let boundPort = null;
      let nextClientId = 1;
      const clients = new Map(); // clientId -> net.Socket
      let cleanedUp = false;

      const destroyClient = (clientId, { notify = false } = {}) => {
        const sock = clients.get(clientId);
        if (!sock) return;
        clients.delete(clientId);
        if (notify) {
          sendJson(ws, { op: "close", clientId });
        }
        try {
          sock.destroy();
        } catch (_) {
          /* ignore */
        }
      };

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (listener) {
          try {
            listener.close();
          } catch (_) {
            /* ignore */
          }
          listener = null;
          boundPort = null;
        }
        for (const [clientId] of [...clients.entries()]) {
          destroyClient(clientId);
        }
      };

      const startListen = (requestedPort) => {
        if (listener) {
          sendJson(ws, { op: "error", message: "already listening on this connection" });
          return;
        }
        const port =
          Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
            ? requestedPort
            : 0;

        const srv = net.createServer((sock) => {
          if (clients.size >= UNO_R4_RELAY_MAX_CLIENTS) {
            try {
              sock.destroy();
            } catch (_) {
              /* ignore */
            }
            return;
          }
          const clientId = nextClientId++;
          clients.set(clientId, sock);
          sendJson(ws, { op: "accept", clientId });

          let resumeTimer = null;
          const maybeResume = () => {
            resumeTimer = null;
            if (!sock.destroyed && (ws.bufferedAmount || 0) < 1024 * 1024) {
              try {
                sock.resume();
              } catch (_) {
                /* ignore */
              }
            } else if (!sock.destroyed) {
              resumeTimer = setTimeout(maybeResume, 50);
            }
          };

          sock.on("data", (chunk) => {
            for (let off = 0; off < chunk.length; off += UNO_R4_RELAY_MAX_CHUNK_BYTES) {
              const slice = chunk.subarray(off, off + UNO_R4_RELAY_MAX_CHUNK_BYTES);
              sendJson(ws, {
                op: "data",
                clientId,
                dataB64: Buffer.from(slice).toString("base64"),
              });
            }
            if ((ws.bufferedAmount || 0) > 1024 * 1024 && !sock.destroyed) {
              try {
                sock.pause();
              } catch (_) {
                /* ignore */
              }
              if (!resumeTimer) resumeTimer = setTimeout(maybeResume, 50);
            }
          });
          const onGone = () => {
            if (resumeTimer) {
              clearTimeout(resumeTimer);
              resumeTimer = null;
            }
            // Only notify if this socket is still the mapped one.
            if (clients.get(clientId) === sock) {
              destroyClient(clientId, { notify: true });
            }
          };
          sock.on("end", onGone);
          sock.on("close", onGone);
          sock.on("error", onGone);
        });

        const onError = (error) => {
          if (listener === srv) {
            listener = null;
            boundPort = null;
          }
          if (error?.code === "EADDRINUSE" && port !== 0) {
            // Requested port busy: retry ephemeral and report ACTUAL.
            listener = null;
            startListen(0);
            return;
          }
          sendJson(ws, { op: "error", message: String(error?.message || error) });
        };

        listener = srv;
        srv.once("error", onError);
        srv.listen(port, "0.0.0.0", () => {
          srv.removeListener("error", onError);
          // Post-bind server errors must not crash the host process;
          // surface them as protocol errors and drop the listener.
          srv.on("error", (error) => {
            if (listener === srv) {
              listener = null;
              boundPort = null;
            }
            sendJson(ws, { op: "error", message: String(error?.message || error) });
          });
          const actual = srv.address()?.port;
          boundPort = typeof actual === "number" ? actual : port;
          sendJson(ws, { op: "listening", port: boundPort });
        });
      };

      ws.on("message", (rawPayload) => {
        let payload;
        try {
          payload = JSON.parse(String(rawPayload || "{}"));
        } catch (error) {
          sendJson(ws, { op: "error", message: `invalid JSON: ${error?.message || error}` });
          return;
        }

        switch (payload?.op) {
          case "listen": {
            startListen(payload.port);
            break;
          }
          case "stopListen": {
            if (listener) {
              const srv = listener;
              listener = null;
              boundPort = null;
              try {
                srv.close();
              } catch (_) {
                /* ignore */
              }
            }
            break;
          }
          case "send": {
            const clientId = payload.clientId;
            const sock = clients.get(clientId);
            if (!sock || sock.destroyed) {
              sendJson(ws, { op: "error", message: `no such client: ${clientId}` });
              break;
            }
            let buf;
            try {
              buf = Buffer.from(String(payload.dataB64 || ""), "base64");
            } catch (error) {
              sendJson(ws, { op: "error", message: `invalid dataB64: ${error?.message || error}` });
              break;
            }
            if (buf.length) {
              try {
                sock.write(buf);
              } catch (error) {
                sendJson(ws, { op: "error", message: String(error?.message || error) });
              }
            }
            break;
          }
          case "close": {
            // Client-initiated: destroy without echoing a close frame.
            destroyClient(payload.clientId);
            break;
          }
          default: {
            sendJson(ws, { op: "error", message: `unknown op: ${payload?.op}` });
            break;
          }
        }
      });

      ws.on("close", cleanup);
      ws.on("error", cleanup);
    });

    console.log(`UNO R4 WiFi relay WebSocket server ready on ${UNO_R4_RELAY_WS_PATH}`);
    return true;
  } catch (error) {
    console.warn(
      "UNO R4 WiFi relay WebSocket server unavailable. Install 'ws' to enable WiFiServer relay.",
      error?.message || error,
    );
    return false;
  }
}
