"use strict";
/** 口令哈希与会话。scrypt + 随机盐，会话存库。 */
const crypto = require("node:crypto");
const { q, now } = require("./db");

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SESSION_TTL = 1000 * 60 * 60 * 24 * 14;

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(plain, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

function verifyPassword(plain, stored) {
  try {
    const [algo, N, r, p, saltB64, keyB64] = String(stored).split("$");
    if (algo !== "scrypt") return false;
    const salt = Buffer.from(saltB64, "base64");
    const expect = Buffer.from(keyB64, "base64");
    const got = crypto.scryptSync(plain, salt, expect.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(got, expect);
  } catch {
    return false;
  }
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  q.insertSession.run(token, userId, now() + SESSION_TTL);
  return token;
}

function userFromToken(token) {
  if (!token) return null;
  q.purgeSessions.run(now());
  const s = q.sessionByToken.get(token);
  if (!s || s.expires_at < now()) return null;
  const u = q.userById.get(s.user_id);
  if (!u || !u.is_active) return null;
  return u;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

module.exports = {
  hashPassword,
  verifyPassword,
  createSession,
  userFromToken,
  parseCookies,
  q,
};
