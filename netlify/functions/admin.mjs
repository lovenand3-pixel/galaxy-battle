import { getStore } from "@netlify/blobs";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const STORE_NAME = "galaxy-battle-leaderboard";
const SCORES_KEY = "top-scores-v3";
const CONFIG_KEY = "site-config";
const AUTH_KEY = "admin-auth";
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

function safeCompareText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function hashPassword(password, saltHex) {
  return scryptSync(String(password), String(saltHex), 32).toString("hex");
}

function verifyHashedPassword(password, authRecord) {
  if (!authRecord || !authRecord.salt || !authRecord.hash) return false;
  const derived = hashPassword(password, authRecord.salt);
  return safeCompareText(derived, authRecord.hash);
}

function sanitizeText(raw, maxLen, fallback = "") {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeInt(val, min, max) {
  const num = Math.floor(Number(val));
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

function sanitizeCountry(raw) {
  const cleaned = String(raw || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  return cleaned.length === 2 ? cleaned : null;
}

function dedupeAndSortEntries(entries) {
  const byPlayer = new Map();
  for (const rawItem of entries) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const name = sanitizeText(rawItem.name, 16, "Player");
    const key = name.toLowerCase();
    const cleanItem = {
      name,
      score: sanitizeInt(rawItem.score, 0, 10000000),
      level: sanitizeInt(rawItem.level, 1, 10000),
      damage: sanitizeInt(rawItem.damage, 0, 50000000),
      countryCode: rawItem.countryCode || null,
      updatedAt: Number(rawItem.updatedAt) || 0
    };
    const prev = byPlayer.get(key);
    const better =
      !prev ||
      cleanItem.score > prev.score ||
      (cleanItem.score === prev.score && cleanItem.level > prev.level) ||
      (cleanItem.score === prev.score && cleanItem.level === prev.level && cleanItem.damage > prev.damage);
    if (better) {
      byPlayer.set(key, {
        ...cleanItem,
        countryCode: cleanItem.countryCode || prev?.countryCode || null
      });
    }
  }
  return Array.from(byPlayer.values())
    .sort(
      (a, b) =>
        (b.score - a.score) ||
        (b.level - a.level) ||
        (b.damage - a.damage) ||
        ((a.updatedAt || 0) - (b.updatedAt || 0))
    )
    .slice(0, MAX_ENTRIES);
}

async function readState(store) {
  const [rawScores, rawConfig] = await Promise.all([
    store.get(SCORES_KEY, { type: "json" }),
    store.get(CONFIG_KEY, { type: "json" })
  ]);
  const entries = Array.isArray(rawScores) ? dedupeAndSortEntries(rawScores) : [];
  const siteConfig = rawConfig && typeof rawConfig === "object"
    ? { ...DEFAULT_CONFIG, ...rawConfig }
    : { ...DEFAULT_CONFIG };
  return { entries, siteConfig };
}

export default async function handler(req) {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });
  const envPassword = Netlify.env.get("ADMIN_PASSWORD") || "";

  // GET /api/admin -> tells the UI whether an owner password is already set
  if (req.method === "GET") {
    try {
      if (envPassword) {
        return jsonResponse({ configured: true });
      }
      const authRecord = await store.get(AUTH_KEY, { type: "json" });
      return jsonResponse({ configured: Boolean(authRecord && authRecord.hash) });
    } catch (err) {
      return jsonResponse({ error: "Admin status error", details: err?.message || String(err) }, 500);
    }
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  try {
    const action = String(body.action || "");

    // One-time secure first-setup password creation (only works when no password exists yet)
    if (action === "setup") {
      if (envPassword) {
        return jsonResponse({ error: "Admin password is already configured." }, 409);
      }
      const newPass = String(body.password || "");
      if (newPass.length < 6 || newPass.length > 64) {
        return jsonResponse({ error: "Password must be 6 to 64 characters long." }, 400);
      }
      const salt = randomBytes(16).toString("hex");
      const hash = hashPassword(newPass, salt);
      const writeRes = await store.setJSON(
        AUTH_KEY,
        { salt, hash, createdAt: Date.now() },
        { onlyIfNew: true }
      );
      if (writeRes && writeRes.modified === false) {
        return jsonResponse({ error: "Admin password was already set. Please log in." }, 409);
      }
      const { entries, siteConfig } = await readState(store);
      return jsonResponse({ ok: true, entries, config: siteConfig });
    }

    // Verify owner password (supports Netlify env var OR saved salted hash)
    const suppliedPassword = req.headers.get("x-admin-password") || "";
    const authRecord = envPassword ? null : await store.get(AUTH_KEY, { type: "json" });

    if (!envPassword && (!authRecord || !authRecord.hash)) {
      return jsonResponse(
        { error: "No admin password set yet. Create your owner password first.", needsSetup: true },
        428
      );
    }

    const isValid = envPassword
      ? safeCompareText(suppliedPassword, envPassword)
      : verifyHashedPassword(suppliedPassword, authRecord);

    if (!suppliedPassword || !isValid) {
      return jsonResponse({ error: "Wrong admin password." }, 401);
    }

    if (action === "verify") {
      const { entries, siteConfig } = await readState(store);
      return jsonResponse({ ok: true, entries, config: siteConfig });
    }

    if (action === "changePassword") {
      if (envPassword) {
        return jsonResponse({ error: "Password is managed by Netlify ADMIN_PASSWORD env var." }, 400);
      }
      const nextPass = String(body.newPassword || "");
      if (nextPass.length < 6 || nextPass.length > 64) {
        return jsonResponse({ error: "New password must be 6 to 64 characters long." }, 400);
      }
      const salt = randomBytes(16).toString("hex");
      const hash = hashPassword(nextPass, salt);
      await store.setJSON(AUTH_KEY, { salt, hash, updatedAt: Date.now() });
      return jsonResponse({ ok: true });
    }

    if (action === "updateConfig") {
      const nextConfig = {
        gameTitle: sanitizeText(body.gameTitle, 32, DEFAULT_CONFIG.gameTitle),
        welcomeText: sanitizeText(body.welcomeText, 140, DEFAULT_CONFIG.welcomeText),
        announcement: sanitizeText(body.announcement, 160, ""),
        updatedAt: Date.now()
      };
      await store.setJSON(CONFIG_KEY, nextConfig);
      const { entries } = await readState(store);
      return jsonResponse({ ok: true, config: nextConfig, entries });
    }

    if (action === "upsertPlayer") {
      const name = sanitizeText(body.name, 16, "");
      if (!name) {
        return jsonResponse({ error: "Player name is required." }, 400);
      }
      const score = sanitizeInt(body.score, 0, 10000000);
      const level = sanitizeInt(body.level, 1, 10000);
      const damage = sanitizeInt(body.damage, 0, 50000000);
      const countryCode = sanitizeCountry(body.countryCode);
      const keyLower = name.toLowerCase();

      const { entries, siteConfig } = await readState(store);
      const idx = entries.findIndex(
        (item) => typeof item?.name === "string" && item.name.toLowerCase() === keyLower
      );

      const record = {
        name,
        score,
        level,
        damage,
        countryCode: countryCode || (idx >= 0 ? entries[idx].countryCode || null : null),
        updatedAt: Date.now()
      };

      if (idx >= 0) {
        entries[idx] = record;
      } else {
        entries.push(record);
      }

      const sorted = dedupeAndSortEntries(entries);
      await store.setJSON(SCORES_KEY, sorted);
      return jsonResponse({ ok: true, entries: sorted, config: siteConfig });
    }

    if (action === "deletePlayer") {
      const target = sanitizeText(body.name, 16, "").toLowerCase();
      if (!target) {
        return jsonResponse({ error: "Player name is required." }, 400);
      }
      const { entries, siteConfig } = await readState(store);
      const filtered = entries.filter(
        (item) => typeof item?.name !== "string" || item.name.toLowerCase() !== target
      );
      await store.setJSON(SCORES_KEY, filtered);
      return jsonResponse({ ok: true, entries: filtered, config: siteConfig });
    }

    if (action === "clearLeaderboard") {
      const { siteConfig } = await readState(store);
      await store.setJSON(SCORES_KEY, []);
      return jsonResponse({ ok: true, entries: [], config: siteConfig });
    }

    return jsonResponse({ error: "Unknown admin action." }, 400);
  } catch (err) {
    return jsonResponse(
      { error: "Admin service error", details: err?.message || String(err) },
      500
    );
  }
}

export const config = {
  path: "/api/admin",
  method: ["GET", "POST"]
};
