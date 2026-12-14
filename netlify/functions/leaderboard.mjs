import { getStore } from "@netlify/blobs";

const STORE_NAME = "galaxy-battle-leaderboard";
const BLOB_KEY = "top-scores";
const MAX_ENTRIES = 50;

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: BASE_HEADERS
  });
}

function sanitizeName(raw) {
  const cleaned = String(raw || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 16);
  return cleaned || "Player";
}

function sanitizeInt(val, min, max) {
  const num = Math.floor(Number(val));
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

function sortEntries(entries) {
  return entries.sort(
    (a, b) =>
      (b.score - a.score) ||
      (b.level - a.level) ||
      (b.damage - a.damage) ||
      ((a.updatedAt || 0) - (b.updatedAt || 0))
  );
}

export default async function handler(req) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: BASE_HEADERS });
  }

  try {
    const store = getStore({ name: STORE_NAME, consistency: "strong" });

    if (req.method === "GET") {
      const existing = await store.get(BLOB_KEY, { type: "json" });
      const entries = Array.isArray(existing) ? sortEntries(existing).slice(0, MAX_ENTRIES) : [];
      return jsonResponse({ entries });
    }

    if (req.method === "POST") {
      let body;
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const name = sanitizeName(body.name);
      const score = sanitizeInt(body.score, 0, 10000000);
      const level = sanitizeInt(body.level, 1, 10000);
      const damage = sanitizeInt(body.damage, 0, 50000000);
      const keyLower = name.toLowerCase();

      // Optimistic concurrency retry loop to safely handle simultaneous players worldwide
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await store.getWithMetadata(BLOB_KEY, {
          type: "json",
          consistency: "strong"
        });
        const entries = current && Array.isArray(current.data) ? [...current.data] : [];
        const existingIdx = entries.findIndex(
          (item) => typeof item?.name === "string" && item.name.toLowerCase() === keyLower
        );

        let isNewBest = false;
        let changed = false;

        if (existingIdx >= 0) {
          const prev = entries[existingIdx];
          const improved =
            score > prev.score ||
            (score === prev.score && level > prev.level) ||
            (score === prev.score && level === prev.level && damage > prev.damage);

          if (improved) {
            entries[existingIdx] = {
              name,
              score,
              level,
              damage,
              updatedAt: Date.now()
            };
            isNewBest = true;
            changed = true;
          }
        } else {
          entries.push({
            name,
            score,
            level,
            damage,
            updatedAt: Date.now()
          });
          isNewBest = score > 0 || damage > 0;
          changed = true;
        }

        const sorted = sortEntries(entries).slice(0, MAX_ENTRIES);
        const rankIdx = sorted.findIndex((item) => item.name.toLowerCase() === keyLower);
        const rank = rankIdx >= 0 ? rankIdx + 1 : null;

        if (!changed) {
          return jsonResponse({ entries: sorted, isNewBest: false, rank });
        }

        const writeOpts = current?.etag
          ? { onlyIfMatch: current.etag }
          : { onlyIfNew: true };

        const writeResult = await store.setJSON(BLOB_KEY, sorted, writeOpts);
        if (!writeResult || writeResult.modified !== false) {
          return jsonResponse({ entries: sorted, isNewBest, rank });
        }
      }

      // Final fallback read if high concurrency exhausted retries
      const latest = await store.get(BLOB_KEY, { type: "json" });
      const entries = Array.isArray(latest) ? sortEntries(latest).slice(0, MAX_ENTRIES) : [];
      return jsonResponse({ entries, isNewBest: false, rank: null });
    }

    return jsonResponse({ error: "Method Not Allowed" }, 405);
  } catch (err) {
    return jsonResponse(
      { error: "Leaderboard service error", details: err?.message || String(err) },
      500
    );
  }
}

export const config = {
  path: "/api/leaderboard"
};
