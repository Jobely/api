import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Ip, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { AssistantService } from './assistant.service';
import { AskAssistantDto, AssistantSettingDto } from './dto/assistant.dto';

/** Jobe, l'assistant des responsables : lit et conseille, ne modifie aucune donnée de l'entreprise. */
@ApiTags('assistant')
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  /** Conversation, messages restants et liste « à faire », calculée sans IA. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('ai.use')
  state(@Auth() ctx: RequestContext) {
    return this.assistant.state(ctx);
  }

  @Post('messages')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @RequirePermission('ai.use')
  ask(@Auth() ctx: RequestContext, @Body() dto: AskAssistantDto) {
    return this.assistant.ask(ctx, dto.text);
  }

  @Delete('messages')
  @HttpCode(204)
  @RequirePermission('ai.use')
  clear(@Auth() ctx: RequestContext): Promise<void> {
    return this.assistant.clear(ctx);
  }

  /** Propriétaire seulement (vérifié par la base). */
  @Put('settings')
  @RequirePermission('ai.use')
  setEnabled(@Auth() ctx: RequestContext, @Body() dto: AssistantSettingDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.assistant.setEnabled(ctx, dto.enabled, { ip, userAgent });
  }
}
