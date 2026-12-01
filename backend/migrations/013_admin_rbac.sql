CREATE TABLE IF NOT EXISTS admin_permissions (id TEXT PRIMARY KEY, module TEXT NOT NULL, label TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, protected INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admin_role_permissions (role_id TEXT NOT NULL REFERENCES admin_roles(id), permission_id TEXT NOT NULL REFERENCES admin_permissions(id), PRIMARY KEY(role_id,permission_id));
CREATE TABLE IF NOT EXISTS admin_user_roles (user_id TEXT NOT NULL, role_id TEXT NOT NULL REFERENCES admin_roles(id), PRIMARY KEY(user_id,role_id));
CREATE TABLE IF NOT EXISTS admin_user_permissions (user_id TEXT NOT NULL, permission_id TEXT NOT NULL REFERENCES admin_permissions(id), PRIMARY KEY(user_id,permission_id));
CREATE TABLE IF NOT EXISTS admin_invitations (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_rbac_settings (id TEXT PRIMARY KEY, document TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_financial_approvals (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL);
