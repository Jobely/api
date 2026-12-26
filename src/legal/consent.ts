import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import type { Trx } from '../database/db.service';
import { PRIVACY_POLICY_VERSION } from './privacy-policy';
import { TERMS_VERSION } from './terms';

/** L'accord porte sur les textes affichés : s'ils ont changé entre-temps, la personne les relit. */
export function assertCurrentTexts(shown: { termsVersion: string; privacyPolicyVersion: string }): void {
  if (shown.termsVersion !== TERMS_VERSION) throw apiError.termsChanged();
  if (shown.privacyPolicyVersion !== PRIVACY_POLICY_VERSION) throw apiError.privacyPolicyChanged();
}

/** Garde la version acceptée de chaque texte, avec la date, dans la transaction qui crée l'accès. */
export async function recordConsent(trx: Trx, companyId: string, userId: string): Promise<void> {
  await sql`select set_config('app.current_company', ${companyId}, true)`.execute(trx);
  await sql`
    insert into platform.consent_record (company_id, user_id, purpose, granted, version)
    values (${companyId}, ${userId}, 'terms', true, ${TERMS_VERSION}), (${companyId}, ${userId}, 'privacy_policy', true, ${PRIVACY_POLICY_VERSION})
    on conflict do nothing`.execute(trx);
}
