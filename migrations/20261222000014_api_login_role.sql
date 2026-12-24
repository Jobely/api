-- Up Migration
-- Jobly — 014 Rôle de connexion de l'API (jobly_api).
-- L'API ne doit JAMAIS se connecter avec le propriétaire du schéma (superutilisateur
-- sur Railway) : il ignore la RLS. Elle utilise jobly_api, membre de jobly_app,
-- sans BYPASSRLS. Le rôle est créé SANS mot de passe (connexion impossible) ;
-- le mot de passe est posé par scripts/set-api-role-password.js, sans être journalisé.
DO $do$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_api') THEN
    CREATE ROLE jobly_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT IN ROLE jobly_app;
  END IF;
END
$do$;
ALTER ROLE jobly_api SET statement_timeout = '15s';
