import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import express from "express";
import db from "../src/config/database.js";

// Database is isolated by the test runner's HOME and NODE_ENV.
const userId = "synthetic-session-user";
const institutionId = "synthetic-session-institution";

db.prepare(`
  INSERT INTO institutions
    (id, name, msp_id, status, can_receive)
  VALUES (?, ?, ?, 'approved', 1)
`).run(
  institutionId,
  "Synthetic Session Institution",
  "SyntheticSessionMSP",
);

db.prepare(`
  INSERT INTO users
    (id, username, password_hash, institution_id)
  VALUES (?, ?, ?, ?)
`).run(
  userId,
  "synthetic-session-staff",
  "synthetic-test-only",
  institutionId,
);

db.prepare(`
  INSERT INTO role_assignments (id, user_id, role)
  VALUES (?, ?, 'referral_receiver')
`).run("synthetic-session-role", userId);

mock.module(
  new URL("../src/services/staffAuthService.js", import.meta.url),
  {
    namedExports: {
      authenticateStaff(username, password) {
        if (
          username !== "synthetic-session-staff" ||
          password !== "synthetic-password"
        ) return null;

        return {
          id: userId,
          username,
          role: "org2",
          institution: "SyntheticSessionMSP",
          institutionId,
          permission: "referral_receiver",
          sessionVersion: 1,
        };
      },
    },
  },
);

mock.module(
  new URL("../src/services/adminAuthService.js", import.meta.url),
  { namedExports: { authenticateAdmin: () => null } },
);

const auth = await import("../src/middleware/auth.js");

test("persistent HTTP session lifecycle", async () => {
  const app = express();
  app.use(express.json());
  app.post("/api/auth/login", auth.login);
  app.get("/api/auth/me", auth.requireAuth, auth.me);
  app.post("/api/auth/logout", auth.requireAuth, auth.logout);

  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1");
    listener.once("listening", () => resolve(listener));
    listener.once("error", reject);
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(method, route, cookie, body) {
    return fetch(base + route, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function login() {
    const response = await request(
      "POST",
      "/api/auth/login",
      null,
      {
        username: "synthetic-session-staff",
        password: "synthetic-password",
      },
    );

    assert.equal(response.status, 200);

    const setCookie = response.headers.get("set-cookie");
    assert.match(setCookie ?? "", /HttpOnly/i);
    assert.match(setCookie ?? "", /Path=\/api/i);

    const cookie = setCookie.split(";")[0];
    assert.match(cookie, /^nexusmed_session=/);

    return cookie;
  }

  async function sessionStatus(cookie) {
    const response = await request("GET", "/api/auth/me", cookie);
    return response.status;
  }

  function hashCookie(cookie) {
    return createHash("sha256")
      .update(cookie.slice("nexusmed_session=".length))
      .digest("hex");
  }

  try {
    assert.equal(await sessionStatus(null), 401);

    // Login, persisted token hash, and authenticated request.
    const first = await login();
    assert.equal(await sessionStatus(first), 200);

    const stored = db.prepare(`
      SELECT token_hash FROM auth_sessions WHERE token_hash = ?
    `).get(hashCookie(first));

    assert.ok(stored);
    console.log("HTTP_LOGIN_AND_SQLITE_PERSISTENCE=PASS");

    // Logout must revoke the session.
    const logout = await request(
      "POST", "/api/auth/logout", first,
    );
    assert.equal(logout.status, 200);
    assert.equal(await sessionStatus(first), 401);
    console.log("HTTP_LOGOUT_REVOCATION=PASS");

    // Expired sessions must be rejected.
    const expired = await login();
    db.prepare(`
      UPDATE auth_sessions SET expires_at = 0
      WHERE token_hash = ?
    `).run(hashCookie(expired));

    assert.equal(await sessionStatus(expired), 401);
    console.log("HTTP_EXPIRED_SESSION_DENIED=PASS");

    // Incrementing session_version invalidates old sessions.
    const versioned = await login();
    db.prepare(`
      UPDATE users SET session_version = 2 WHERE id = ?
    `).run(userId);

    assert.equal(await sessionStatus(versioned), 401);
    console.log("HTTP_SESSION_VERSION_INVALIDATION=PASS");

    db.prepare(`
      UPDATE users SET session_version = 1 WHERE id = ?
    `).run(userId);

    // Disabling user invalidates a valid session.
    const disabled = await login();
    db.prepare(`
      UPDATE users SET status = 'disabled' WHERE id = ?
    `).run(userId);

    assert.equal(await sessionStatus(disabled), 401);
    console.log("HTTP_DISABLED_USER_DENIED=PASS");

    console.log("SESSION_HTTP_FINAL_GATE=PASS");
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    db.close();
  }
});
