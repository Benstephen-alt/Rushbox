export class AccountCredentials {
  constructor(database) {
    this.db = database;
  }
  read(userId) {
    return this.db
      .prepare("SELECT * FROM password_reset_credentials WHERE user_id=?")
      .get(userId);
  }
  hydrate(accounts) {
    for (const account of accounts) {
      const row = this.read(account.id);
      if (row)
        Object.assign(account, { salt: row.salt, passwordHash: row.password_hash });
    }
  }
}
