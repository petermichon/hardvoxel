import { request } from "node:http";

export class IngressError extends Error {
  constructor(message) {
    super(message);
    this.name = "IngressError";
  }
}

export function buildAppRoute(routes, routeId = "hardvoxel-apps") {
  return {
    "@id": routeId,
    handle: [
      {
        handler: "subroute",
        routes: [
          ...routes.map((route) => ({
            match: [{ host: [route.host] }],
            handle: [
              {
                handler: "reverse_proxy",
                upstreams: [{ dial: route.upstream }],
              },
            ],
          })),
          {
            handle: [{ handler: "static_response", status_code: 404 }],
          },
        ],
      },
    ],
  };
}

export function createCaddyIngress(options = {}) {
  const adminUrl = (options.adminUrl ?? "http://127.0.0.1:2019").replace(/\/$/, "");
  const adminSocket = options.adminSocket ?? null;
  const routeId = options.routeId ?? "hardvoxel-apps";
  const fetchImpl = options.fetchImpl ?? fetch;

  async function setRoutes(routes) {
    const path = `/id/${encodeURIComponent(routeId)}`;
    const body = JSON.stringify(buildAppRoute(routes, routeId));

    if (adminSocket) {
      await postUnix(adminSocket, path, body);
      return;
    }

    const response = await fetchImpl(`${adminUrl}${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new IngressError(
        `Caddy rejected the route update (${response.status}): ${text || "no response body"}`,
      );
    }
  }

  return { setRoutes };
}

function postUnix(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
            return;
          }
          const text = Buffer.concat(chunks).toString("utf8");
          reject(
            new IngressError(
              `Caddy rejected the route update (${res.statusCode}): ${text || "no response body"}`,
            ),
          );
        });
      },
    );

    req.on("error", (error) => {
      reject(new IngressError(`could not reach Caddy: ${error.message}`));
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error("Caddy admin request timed out"));
    });
    req.end(body);
  });
}
