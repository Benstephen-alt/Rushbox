CREATE TABLE IF NOT EXISTS finance_accounts (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL CHECK(environment IN ('legacy','mock','test','live')),
  kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  normal_side TEXT NOT NULL CHECK(normal_side IN ('DEBIT','CREDIT')),
  protected INTEGER NOT NULL CHECK(protected IN (0,1)),
  UNIQUE(environment,kind,owner_id)
);
CREATE TABLE IF NOT EXISTS finance_journals (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  reference TEXT NOT NULL,
  signature TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('DRAFT','POSTED')),
  created_at INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  UNIQUE(environment,reference)
);
CREATE TABLE IF NOT EXISTS finance_lines (
  id INTEGER PRIMARY KEY,
  journal_id TEXT NOT NULL REFERENCES finance_journals(id),
  account_id TEXT NOT NULL REFERENCES finance_accounts(id),
  debit_kobo INTEGER NOT NULL CHECK(typeof(debit_kobo)='integer' AND debit_kobo>=0 AND debit_kobo<=9007199254740991),
  credit_kobo INTEGER NOT NULL CHECK(typeof(credit_kobo)='integer' AND credit_kobo>=0 AND credit_kobo<=9007199254740991),
  CHECK((debit_kobo>0 AND credit_kobo=0) OR (credit_kobo>0 AND debit_kobo=0))
);
CREATE INDEX IF NOT EXISTS finance_lines_account ON finance_lines(account_id,journal_id);
CREATE TRIGGER IF NOT EXISTS finance_lines_insert_guard BEFORE INSERT ON finance_lines BEGIN
  SELECT CASE WHEN (SELECT status FROM finance_journals WHERE id=NEW.journal_id)!='DRAFT' THEN RAISE(ABORT,'Posted journals are immutable') END;
  SELECT CASE WHEN (SELECT environment FROM finance_accounts WHERE id=NEW.account_id)!=(SELECT environment FROM finance_journals WHERE id=NEW.journal_id) THEN RAISE(ABORT,'Financial environments cannot be mixed') END;
END;
CREATE TRIGGER IF NOT EXISTS finance_post_balanced BEFORE UPDATE OF status ON finance_journals WHEN NEW.status='POSTED' BEGIN
  SELECT CASE WHEN (SELECT COUNT(*) FROM finance_lines WHERE journal_id=NEW.id)<2 OR (SELECT coalesce(sum(debit_kobo-credit_kobo),1) FROM finance_lines WHERE journal_id=NEW.id)!=0 THEN RAISE(ABORT,'Journal must balance') END;
  SELECT CASE WHEN EXISTS (
    SELECT a.id FROM finance_accounts a JOIN finance_lines l ON l.account_id=a.id JOIN finance_journals j ON j.id=l.journal_id
    WHERE a.protected=1 AND (j.status='POSTED' OR j.id=NEW.id)
    GROUP BY a.id HAVING SUM(CASE WHEN a.normal_side='DEBIT' THEN l.debit_kobo-l.credit_kobo ELSE l.credit_kobo-l.debit_kobo END)<0
  ) THEN RAISE(ABORT,'Insufficient cleared balance') END;
END;
CREATE TRIGGER IF NOT EXISTS finance_journal_insert_guard BEFORE INSERT ON finance_journals WHEN NEW.status!='DRAFT' BEGIN SELECT RAISE(ABORT,'Post a balanced draft journal'); END;
CREATE TRIGGER IF NOT EXISTS finance_journal_immutable BEFORE UPDATE ON finance_journals WHEN OLD.status='POSTED' BEGIN SELECT RAISE(ABORT,'Posted journals are immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_journal_delete_guard BEFORE DELETE ON finance_journals BEGIN SELECT RAISE(ABORT,'Journals cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS finance_line_no_update BEFORE UPDATE ON finance_lines BEGIN SELECT RAISE(ABORT,'Journal lines are immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_line_no_delete BEFORE DELETE ON finance_lines BEGIN SELECT RAISE(ABORT,'Journal lines are immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_account_no_update BEFORE UPDATE ON finance_accounts BEGIN SELECT RAISE(ABORT,'Financial accounts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_account_no_delete BEFORE DELETE ON finance_accounts BEGIN SELECT RAISE(ABORT,'Financial accounts are immutable'); END;

CREATE TABLE IF NOT EXISTS finance_pricing (
  id TEXT PRIMARY KEY, environment TEXT NOT NULL,
  effective_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  actor_id TEXT NOT NULL, reason TEXT NOT NULL, document TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS finance_pricing_effective ON finance_pricing(environment,effective_at);
CREATE TRIGGER IF NOT EXISTS finance_pricing_no_update BEFORE UPDATE ON finance_pricing BEGIN SELECT RAISE(ABORT,'Pricing versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_pricing_no_delete BEFORE DELETE ON finance_pricing BEGIN SELECT RAISE(ABORT,'Pricing history is immutable'); END;
CREATE TABLE IF NOT EXISTS finance_records (
  collection TEXT NOT NULL, id TEXT NOT NULL, environment TEXT NOT NULL, document TEXT NOT NULL,
  PRIMARY KEY(collection,id,environment)
);
CREATE TABLE IF NOT EXISTS finance_audit (
  id TEXT PRIMARY KEY, environment TEXT NOT NULL, created_at INTEGER NOT NULL, document TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS finance_audit_no_update BEFORE UPDATE ON finance_audit BEGIN SELECT RAISE(ABORT,'Financial audit is immutable'); END;
CREATE TRIGGER IF NOT EXISTS finance_audit_no_delete BEFORE DELETE ON finance_audit BEGIN SELECT RAISE(ABORT,'Financial audit is immutable'); END;
