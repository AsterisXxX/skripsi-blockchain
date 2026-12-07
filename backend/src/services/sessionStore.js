import db from "../config/database.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY
      CHECK (length(token_hash) = 64),
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    role TEXT NOT NULL,
    institution TEXT,
    institution_id TEXT,
    permission TEXT,
    session_version INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry
  ON auth_sessions(expires_at);
`);

const insert = db.prepare(`
  INSERT INTO auth_sessions (
    token_hash, user_id, username, role,
    institution, institution_id, permission,
    session_version, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const select = db.prepare(`
  SELECT user_id, username, role, institution,
         institution_id, permission, session_version, expires_at
  FROM auth_sessions
  WHERE token_hash = ?
`);

const remove = db.prepare(`
  DELETE FROM auth_sessions WHERE token_hash = ?
`);

const purgeExpired = db.prepare(`
  DELETE FROM auth_sessions WHERE expires_at <= ?
`);

export function saveSession(tokenHash, session) {
  purgeExpired.run(Date.now());

  insert.run(
    tokenHash,
    session.userId,
    session.username,
    session.role,
    session.institution ?? null,
    session.institutionId ?? null,
    session.permission ?? null,
    session.sessionVersion,
    session.expiresAt,
  );
}

export function loadSession(tokenHash) {
  const row = select.get(tokenHash);
  if (!row) return null;

  return {
    userId: row.user_id,
    username: row.username,
    role: row.role,
    institution: row.institution,
    institutionId: row.institution_id,
    permission: row.permission,
    sessionVersion: row.session_version,
    expiresAt: row.expires_at,
  };
}

export function deleteSession(tokenHash) {
  remove.run(tokenHash);
}
