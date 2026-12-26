import type { ColumnType, Generated } from 'kysely';

/** Types minimaux des tables utilisées par l'API (à étendre module par module). */
type Ts = ColumnType<Date, Date | string | undefined, Date | string | null>;

export interface UserAccountTable {
  id: Generated<string>;
  email: string;
  password_hash: string | null;
  status: 'pending' | 'active' | 'locked' | 'disabled';
  locale: string;
  failed_login_count: number;
  locked_until: Date | null;
  last_login_at: Date | null;
  email_verified_at: Date | null; // nul : pas d'invitation par e-mail
  temporary_password_expires_at: Date | null; // non nul : à changer avant toute autre action
}

export interface DeviceSessionTable {
  id: Generated<string>;
  user_id: string;
  company_id: string | null;
  membership_id: string | null;
  token_family: string;
  rotated_from: string | null;
  refresh_token_hash: Buffer;
  device_label: string | null;
  user_agent: string | null;
  ip_address: string | null;
  mfa_verified_at: Date | null;
  created_at: Generated<Ts>;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

export interface CompanyTable {
  id: string;
  legal_name: string;
  display_name: string;
  country_code: string;
  default_timezone: string;
  default_currency: string;
  status: string;
  deletion_at: Date | null;
  deletion_requested_by: string | null;
}

export interface MembershipTable {
  id: string;
  company_id: string;
  user_id: string;
  status: string;
}

export interface EmployeeTable {
  id: string;
  company_id: string;
  membership_id: string | null;
  first_name: string;
  last_name: string;
  job_title: string | null;
}

export interface AuditLogTable {
  id: Generated<string>;
  company_id: string;
  actor_user_id: string | null;
  actor_membership_id: string | null;
  action: string;
  outcome: 'success' | 'denied' | 'failure';
  resource_type: string | null;
  resource_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  details: ColumnType<Record<string, unknown>, string, never>;
}

export interface DB {
  'audit.audit_log': AuditLogTable;
  'platform.user_account': UserAccountTable;
  'platform.device_session': DeviceSessionTable;
  'platform.company': CompanyTable;
  'platform.membership': MembershipTable;
  'hr.employee': EmployeeTable;
}
