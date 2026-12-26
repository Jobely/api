import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { AssistantModel, ModelAnswer, ModelMessage, ModelQuotaError } from './assistant-model';

const TIMEOUT_MS = 30_000;
const MAX_ANSWER_TOKENS = 700;
const DAILY_QUOTA_USED = '3036'; // https://developers.cloudflare.com/workers-ai/platform/errors/

interface Completion {
  choices?: { message?: { content?: unknown }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/ */
@Injectable()
export class CloudflareModel extends AssistantModel {
  private readonly logger = new Logger(CloudflareModel.name);

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) { super(); }

  get configured(): boolean {
    return Boolean(this.env.assistant);
  }

  async ask(messages: ModelMessage[]): Promise<ModelAnswer> {
    const config = this.env.assistant;
    if (!config) throw new Error('Assistant non configuré.');
    let res: Response;
    let raw: string;
    try {
      res = await fetch(`${config.apiUrl}/client/v4/accounts/${config.accountId}/ai/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
        // Réponse directe : une phase de réflexion consommerait le quota sans être montrée.
        body: JSON.stringify({ model: config.model, messages, temperature: 0.2, max_completion_tokens: MAX_ANSWER_TOKENS, chat_template_kwargs: { enable_thinking: false } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      raw = await res.text();
    } catch (e) {
      this.logger.error(`Fournisseur d'IA injoignable (${(e as Error).name})`);
      throw new Error('Fournisseur d\'IA injoignable.');
    }
    if (!res.ok) {
      const code = /"code"\s*:\s*"?(\d{3,5})/.exec(raw)?.[1] ?? '';
      this.logger.error(`Le fournisseur d'IA a refusé la demande (HTTP ${res.status}${code ? `, ${code}` : ''})`);
      throw res.status === 429 && raw.includes(DAILY_QUOTA_USED) ? new ModelQuotaError('Quota du jour épuisé.') : new Error('Demande refusée par le fournisseur d\'IA.');
    }
    const body = parse(raw);
    const choice = body?.choices?.[0];
    const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
    if (!text) {
      this.logger.error('Le fournisseur d\'IA a renvoyé une réponse vide ou illisible.');
      throw new Error('Réponse vide.');
    }
    return {
      text: choice?.finish_reason === 'length' ? `${text}…` : text,
      inputTokens: body?.usage?.prompt_tokens ?? 0, outputTokens: body?.usage?.completion_tokens ?? 0,
    };
  }
}

function parse(raw: string): Completion | null {
  try { return JSON.parse(raw) as Completion | null; } catch { return null; }
}
