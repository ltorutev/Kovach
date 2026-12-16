-- Creates the role and database that Phoenix uses for its own storage.
-- Phoenix creates and migrates its tables itself on start: nothing here defines them.
-- Safe to run again: it only creates what is missing.
--
-- Run with setup-db.ps1, which passes the password as the psql variable phoenix_password.

\set ON_ERROR_STOP on

SELECT format('CREATE ROLE phoenix LOGIN PASSWORD %L', :'phoenix_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'phoenix') \gexec

SELECT 'CREATE DATABASE phoenix OWNER phoenix'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'phoenix') \gexec

-- Least privilege: by default every role may connect to every database.
-- Phoenix only gets its own database, and nobody else gets into it.
REVOKE CONNECT ON DATABASE phoenix FROM PUBLIC;
GRANT CONNECT ON DATABASE phoenix TO phoenix;
REVOKE CONNECT ON DATABASE kovach FROM PUBLIC;
