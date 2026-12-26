import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { fromMinor } from '../common/money';
import { DbService } from '../database/db.service';
import type { ListCompaniesDto } from './dto/admin.dto';

const MONTHS = 12;

interface CompanyRow { id: string; name: string; legalName: string; country: string; createdAt: Date; state: string; plan: string | null }
interface MinorRow { minor: string; digits: number }
const withAmount = <T extends MinorRow>({ minor, digits, ...row }: T) => ({ ...row, amount: fromMinor(minor, digits) });

/** Abonnement des entreprises et chiffres du tableau de bord, en lecture seule. Ni employé, ni compte, ni adresse, ni effectif (migration 050). */
@Injectable()
export class AdminCompaniesService {
  constructor(private readonly db: DbService) {}

  list(q: ListCompaniesDto) {
    return this.db.withAdmin(async (trx) => {
      const { rows } = await sql<CompanyRow>`select * from billing.admin_companies(${q.search || null}, ${q.state ?? null}, ${q.cursor ?? null}::uuid, ${q.limit + 1})`.execute(trx);
      const items = rows.slice(0, q.limit);
      return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
    });
  }

  get(id: string) {
    return this.db.withAdmin(async (trx) => {
      const { rows: [company] } = await sql<CompanyRow>`select * from billing.admin_company(${id})`.execute(trx);
      if (!company) throw apiError.resourceNotFound();
      const invoices = (await sql<MinorRow>`select * from billing.admin_invoices(${id})`.execute(trx)).rows.map(withAmount);
      const events = (await sql`select * from billing.admin_events(${id})`.execute(trx)).rows;
      return { ...company, invoices, events };
    });
  }

  overview() {
    return this.db.withAdmin(async (trx) => {
      const { rows: [situation] } = await sql<object>`select * from billing.admin_situation()`.execute(trx);
      const growth = (await sql`select * from billing.admin_growth(${MONTHS})`.execute(trx)).rows;
      const revenue = (await sql<MinorRow>`select * from billing.admin_revenue(${MONTHS})`.execute(trx)).rows.map(withAmount);
      return { ...situation, growth, revenue };
    });
  }
}
