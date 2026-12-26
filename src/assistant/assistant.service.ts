import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { LeaveRequestsService } from '../leave/leave-requests.service';
import { TimeEntriesService } from '../time-entries/time-entries.service';
import { loadFacts, monthToClose, Todo } from './assistant-facts';
import { AssistantModel, ModelAnswer, ModelQuotaError } from './assistant-model';
import { systemPrompt } from './assistant-prompt';

/** Messages précédents renvoyés au modèle : assez pour suivre une question, sans tout transmettre à chaque fois. */
const HISTORY = 6;
const SHOWN = 100;
const MAX_STORED = 8000; // contrainte ai_message_length

export interface ChatMessage { id: string; role: 'user' | 'assistant'; text: string; at: Date }
export interface AssistantUsage { used: number; /** `null` : illimité. */ limit: number | null }
export interface AssistantState extends AssistantUsage {
  /** Faux : aucun fournisseur d'IA n'est configuré sur ce serveur. */
  available: boolean;
  enabled: boolean;
  /** Le propriétaire active ou désactive Jobe pour l'entreprise. */
  canEnable: boolean;
  todo: Todo;
  messages: ChatMessage[];
}

interface Meta { ip?: string; userAgent?: string }
interface Reservation { o_status: 'ok' | 'disabled' | 'limit' | 'exhausted'; o_day: string; o_total_day: string }

const messageColumns = sql`m.id, m.role, m.content as text, m.created_at as at`;

@Injectable()
export class AssistantService {
  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService, private readonly model: AssistantModel,
    private readonly hours: TimeEntriesService, private readonly leave: LeaveRequestsService,
  ) {}

  async state(ctx: RequestContext): Promise<AssistantState> {
    const todo = await this.todo(ctx);
    return this.db.withContext(ctx, async (trx) => {
      const { rows: [s] } = await sql<{ enabled: boolean; canEnable: boolean }>`
        select coalesce((select a.enabled from platform.assistant_setting a where a.company_id = ${ctx.companyId}), false) as enabled,
               iam.is_owner(${ctx.membershipId}) as "canEnable"`.execute(trx);
      const { rows } = await sql<ChatMessage>`
        select ${messageColumns} from platform.ai_message m order by m.seq desc limit ${SHOWN}`.execute(trx);
      return { available: this.model.configured, ...s, ...await this.usage(trx, ctx), todo, messages: rows.reverse() };
    });
  }

  /** Rien n'est enregistré ni décompté si le fournisseur ne répond pas. Aucune transaction n'attend sa réponse. */
  async ask(ctx: RequestContext, text: string): Promise<AssistantUsage & { messages: ChatMessage[] }> {
    if (!this.model.configured) throw apiError.notConfigured('assistant_not_configured');
    const { rows: [slot] } = await this.db.withContext(ctx, (trx) => sql<Reservation>`
      select o_status, o_day::text, o_total_day::text from platform.use_assistant(${this.env.assistantDailyTotal})`.execute(trx))
      .catch((e) => { throw mapPgError(e); });
    if (slot.o_status === 'disabled') throw apiError.assistantDisabled();
    if (slot.o_status === 'limit') throw apiError.assistantLimitReached();
    if (slot.o_status === 'exhausted') throw apiError.assistantExhausted();

    let answer: ModelAnswer;
    try {
      answer = await this.answer(ctx, text);
    } catch (e) {
      await this.db.withContext(ctx, (trx) => this.settle(trx, slot, null));
      throw e;
    }
    return this.db.withContext(ctx, async (trx) => {
      await this.settle(trx, slot, answer);
      await sql`insert into platform.ai_conversation (company_id, membership_id) values (${ctx.companyId}, ${ctx.membershipId})
                on conflict (membership_id) do nothing`.execute(trx);
      const { rows } = await sql<ChatMessage & { seq: string }>`
        with m as (
          insert into platform.ai_message (company_id, conversation_id, role, content)
          select c.company_id, c.id, v.role, v.content from platform.ai_conversation c
          cross join (values (1, 'user', ${text}), (2, 'assistant', ${answer.text.slice(0, MAX_STORED)})) v (n, role, content)
          where c.membership_id = ${ctx.membershipId} order by v.n
          returning id, role, content, created_at, seq)
        select ${messageColumns} from m order by m.seq`.execute(trx);
      return { messages: rows, ...await this.usage(trx, ctx) };
    });
  }

  /** Efface sa conversation ; les messages déjà utilisés aujourd'hui restent décomptés. */
  async clear(ctx: RequestContext): Promise<void> {
    await this.db.withContext(ctx, (trx) => sql`delete from platform.ai_message`.execute(trx)); // la RLS limite à sa propre conversation
  }

  async setEnabled(ctx: RequestContext, enabled: boolean, meta: Meta): Promise<AssistantState> {
    await this.db.withContext(ctx, async (trx) => {
      await sql`select platform.set_assistant(${enabled})`.execute(trx);
      await writeAudit(trx, ctx, { action: enabled ? 'assistant.enabled' : 'assistant.disabled', ...meta });
    }).catch((e) => { throw mapPgError(e); });
    return this.state(ctx);
  }

  private async answer(ctx: RequestContext, text: string): Promise<ModelAnswer> {
    const todo = await this.todo(ctx);
    const { mask, messages } = await this.db.withContext(ctx, async (trx) => {
      const facts = await loadFacts(trx, ctx, todo);
      const { rows } = await sql<{ role: 'user' | 'assistant'; content: string }>`
        select m.role, m.content from platform.ai_message m order by m.seq desc limit ${HISTORY}`.execute(trx);
      return { mask: facts.mask, messages: [
        { role: 'system' as const, content: systemPrompt(facts.text, ctx.lang ?? 'fr') },
        ...rows.reverse().map((m) => ({ role: m.role, content: facts.mask.hide(m.content) })),
        { role: 'user' as const, content: facts.mask.hide(text) },
      ] };
    });
    try {
      const answer = await this.model.ask(messages);
      return { ...answer, text: mask.reveal(answer.text, ctx.lang === 'en' ? 'an employee' : 'un collaborateur') };
    } catch (e) {
      throw e instanceof ModelQuotaError ? apiError.assistantExhausted() : apiError.assistantUnavailable();
    }
  }

  private async todo(ctx: RequestContext): Promise<Todo> {
    const [hours, leave, month] = [await this.hours.todo(ctx), await this.leave.todo(ctx), await this.db.withContext(ctx, (trx) => monthToClose(trx, ctx))];
    return { hoursToReview: hours.toReview, hoursToAnswer: hours.toAnswer.length, leaveToReview: leave.toReview, monthToClose: month };
  }

  private async settle(trx: Trx, slot: Reservation, answer: ModelAnswer | null): Promise<void> {
    await sql`select platform.settle_assistant(${slot.o_day}::date, ${slot.o_total_day}::date, ${answer !== null},
                                               ${answer?.inputTokens ?? 0}, ${answer?.outputTokens ?? 0})`.execute(trx);
  }

  private async usage(trx: Trx, ctx: RequestContext): Promise<AssistantUsage> {
    const { rows } = await sql<AssistantUsage>`
      select coalesce((select u.messages from platform.ai_usage u where u.membership_id = ${ctx.membershipId}
                       and u.used_on = (now() at time zone app.safe_timezone(c.default_timezone))::date), 0) as used,
             nullif(billing.entitlement(c.id, 'ai.daily_messages'), 'null'::jsonb)::integer as "limit"
      from platform.company c where c.id = ${ctx.companyId}`.execute(trx);
    return rows[0];
  }
}
