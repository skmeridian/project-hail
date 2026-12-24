-- Runs once, when the local development container is first created.
-- Creates the separate database used by integration tests (`pnpm test:db`).
CREATE DATABASE hail_test OWNER hail;
