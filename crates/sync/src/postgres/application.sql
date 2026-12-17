CREATE TABLE IF NOT EXISTS foundation_versions (
    scope TEXT NOT NULL,
    entity TEXT NOT NULL,
    id TEXT NOT NULL,
    revision BIGINT NOT NULL,
    deleted BOOLEAN NOT NULL,
    PRIMARY KEY (scope, entity, id)
);
CREATE TABLE IF NOT EXISTS foundation_receipts (
    mutation_id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    scope TEXT NOT NULL,
    command JSONB NOT NULL,
    event JSONB NOT NULL
);
