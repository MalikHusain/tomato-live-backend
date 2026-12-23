-- Allow riders/users without an initial stored location so Redis GEO rehydration never invents fake coordinates
ALTER TABLE users ALTER COLUMN lat DROP NOT NULL;
ALTER TABLE users ALTER COLUMN lng DROP NOT NULL;
