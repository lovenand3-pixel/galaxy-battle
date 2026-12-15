import type { Config, Context } from "@netlify/edge-functions";

export default async (request: Request, context: Context) => {
  const url = new URL(request.url);

  const payload = {
    game: "Galaxy Battle",
    status: "online",
    timestamp: new Date().toISOString(),
    edgeRegion: context.server?.region ?? "unknown",
    player: {
      country: context.geo.country?.name ?? "Unknown",
      countryCode: context.geo.country?.code ?? null,
      city: context.geo.city ?? null,
      timezone: context.geo.timezone ?? null,
    },
    endpoints: {
      status: `${url.origin}/api/status`,
      leaderboard: `${url.origin}/api/leaderboard`,
    },
  };

  return Response.json(payload, {
    status: 200,
    headers: {
      "cache-control": "no-store",
    },
  });
};

export const config: Config = {
  path: "/api/status",
  method: ["GET"],
};
