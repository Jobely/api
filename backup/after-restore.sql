-- Exécuté dans la même transaction que la restauration. La base revient en arrière : ce qui a été fermé depuis la copie ne doit
-- pas se rouvrir, et rien d'ancien ne doit partir. Chacun se reconnecte.
UPDATE platform.device_session SET revoked_at = now(), revoked_reason = 'restored' WHERE revoked_at IS NULL;
UPDATE platform.admin_session SET revoked_at = now() WHERE revoked_at IS NULL;
UPDATE platform.password_reset SET used_at = now() WHERE used_at IS NULL;
UPDATE platform.email_verification SET expires_at = now() WHERE expires_at > now();
DELETE FROM platform.push_delivery;
