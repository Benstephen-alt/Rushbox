CREATE INDEX IF NOT EXISTS finance_records_owner
ON finance_records(collection, environment, json_extract(document, '$.ownerId'));
