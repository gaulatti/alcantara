import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Public } from '../auth/public.decorator';
import {
  PresenterAuthService,
  type LiveSourceAuthDecision,
} from './presenter-auth.service';

const SERVICE_CREDENTIAL = 'LIVE_SOURCE_AUTH_CREDENTIAL';
const MAX_LOGIN_BYTES = 254;
const MAX_PASSWORD_BYTES = 1024;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1] : null;
}

/** The request's `user` and `password`; an error names the field only. */
function parseLoginBody(body: unknown): { user: string; password: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException(
      'body must be an object with user and password',
    );
  }
  const { user, password } = body as Record<string, unknown>;
  if (
    typeof user !== 'string' ||
    !user.trim() ||
    Buffer.byteLength(user, 'utf8') > MAX_LOGIN_BYTES
  ) {
    throw new BadRequestException('user is invalid');
  }
  if (
    typeof password !== 'string' ||
    !password ||
    Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES
  ) {
    throw new BadRequestException('password is invalid');
  }
  return { user, password };
}

/**
 * Palazzo's live-source decision (gaulatti/alcantara#925). Public for the session guard only: the
 * route is authenticated by the Bearer service credential, checked before any lookup. The credential
 * is unset: 503, never an allow.
 */
@Controller('radio/live-source')
export class LiveSourceAuthController {
  constructor(
    private readonly config: ConfigService,
    private readonly auth: PresenterAuthService,
  ) {}

  @Post('auth')
  @Public()
  @HttpCode(200)
  async authorize(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): Promise<LiveSourceAuthDecision> {
    this.requireServiceCredential(authorization);
    const { user, password } = parseLoginBody(body);
    return this.auth.decide(user, password);
  }

  private requireServiceCredential(authorization: string | undefined): void {
    const expected = this.config.get<string>(SERVICE_CREDENTIAL)?.trim();
    if (!expected) {
      throw new ServiceUnavailableException(
        'Live-source authorization is not configured.',
      );
    }
    const presented = bearerToken(authorization);
    if (
      presented === null ||
      !timingSafeEqual(digest(presented), digest(expected))
    ) {
      throw new UnauthorizedException('Live-source credential required.');
    }
  }
}
