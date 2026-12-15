import { getStore } from "@netlify/blobs";

const STORE_NAME = "galaxy-battle-leaderboard";
const BLOB_KEY = "top-scores";
const CONFIG_KEY = "site-config";
const MAX_ENTRIES = 50;

const DEFAULT_CONFIG = {
  gameTitle: "GALAXY BATTLE",
  welcomeText: "Survive the cosmic battlefield! 6 Enemies + 1 Boss Every Level",
  announcement: "",
  updatedAt: 0
};

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate"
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

export default async function handler(req, context) {
  try {
    const store = getStore({ name: STORE_NAME, consistency: "strong" });

    if (req.method === "GET") {
      const [existing, rawConfig] = await Promise.all([
        store.get(BLOB_KEY, { type: "json" }),
        store.get(CONFIG_KEY, { type: "json" })
      ]);
      const entries = Array.isArray(existing) ? sortEntries(existing).slice(0, MAX_ENTRIES) : [];
      const siteConfig = rawConfig && typeof rawConfig === "object"
        ? { ...DEFAULT_CONFIG, ...rawConfig }
        : { ...DEFAULT_CONFIG };
      return jsonResponse({ entries, config: siteConfig });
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
      const countryCode = context?.geo?.country?.code || null;
      const keyLower = name.toLowerCase();

      let latestSorted = [];
      let finalIsNewBest = false;
      let finalRank = null;

      for (let attempt = 0; attempt < 3; attempt++) {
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
              countryCode: countryCode || prev.countryCode || null,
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
            countryCode,
            updatedAt: Date.now()
          });
          isNewBest = score > 0 || damage > 0;
          changed = true;
        }

        const sorted = sortEntries(entries).slice(0, MAX_ENTRIES);
        const rankIdx = sorted.findIndex((item) => item.name.toLowerCase() === keyLower);
        const rank = rankIdx >= 0 ? rankIdx + 1 : null;

        latestSorted = sorted;
        finalIsNewBest = isNewBest;
        finalRank = rank;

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

      // Final unconditional save if concurrent writes conflicted all 3 times
      await store.setJSON(BLOB_KEY, latestSorted);
      return jsonResponse({ entries: latestSorted, isNewBest: finalIsNewBest, rank: finalRank });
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
  path: "/api/leaderboard",
  method: ["GET", "POST"]
};
