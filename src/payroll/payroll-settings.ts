import { sql } from 'kysely';
import type { Trx } from '../database/db.service';

export interface PayrollSettings {
  /** Une autre personne doit valider ce qui a été préparé. */
  fourEyes: boolean;
  /** Le collaborateur voit une estimation avant la validation. */
  employeeSeesEstimate: boolean;
  overtimeWeeklyHours: number;
  /** Majoration en % ; null : heures supplémentaires signalées, jamais calculées. */
  overtimePercent: number | null;
}

/** Clés de platform.company_setting. */
export const SETTING_KEYS: Record<keyof PayrollSettings, string> = {
  fourEyes: 'payroll.four_eyes',
  employeeSeesEstimate: 'payroll.employee_can_view_estimate',
  overtimeWeeklyHours: 'payroll.overtime_weekly_hours',
  overtimePercent: 'payroll.overtime_percent',
};

export async function loadPayrollSettings(trx: Trx): Promise<PayrollSettings> {
  const { rows } = await sql<{ key: string; value: unknown }>`
    select key, value from platform.company_setting where key in (${sql.join(Object.values(SETTING_KEYS))})`.execute(trx);
  const value = (name: keyof PayrollSettings) => rows.find((r) => r.key === SETTING_KEYS[name])?.value;
  const hours = value('overtimeWeeklyHours');
  const percent = value('overtimePercent');
  return {
    fourEyes: value('fourEyes') === true,
    employeeSeesEstimate: value('employeeSeesEstimate') === true,
    overtimeWeeklyHours: typeof hours === 'number' ? hours : 40,
    overtimePercent: typeof percent === 'number' ? percent : null,
  };
}
