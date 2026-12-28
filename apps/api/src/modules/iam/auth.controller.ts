import { Body, Controller, Get, HttpCode, Inject, Post, Query, Req, Res } from '@nestjs/common';
import { changePasswordSchema, devLoginSchema, firstPasswordSchema, passwordSignInSchema, type SessionUser } from '@skillforge/shared';
import type { CookieOptions, Request, Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit, NoAuditNeeded } from '../../common/audit-context';
import {
  Authenticated,
  CurrentActor,
  FILE_SESSION_COOKIE,
  FILE_SESSION_COOKIE_PATH,
  Public,
  RateLimited,
  ReqMeta,
} from '../../common/decorators';
import { AppError } from '../../common/errors';
import { parse } from '../../common/zod';
import { CONFIG, type AppConfig } from '../../config/config';
import { AuthService, LoginError } from './auth.service';
import { GoogleOidcService } from './google-oidc.service';
import { trackerSettings } from '../integrations/tracker/tracker-settings';
import { PasswordService } from './password.service';
import { clientFingerprint, RefreshStore } from './refresh-store';
import { TokenService } from './token.service';

export const REFRESH_COOKIE = 'sf_rt';
export const OIDC_STATE_COOKIE = 'sf_oidc';
const COOKIE_PATH = '/api/v1/auth';
const OIDC_COOKIE_PATH = '/api/v1/auth/google';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly refresh: RefreshStore,
    private readonly google: GoogleOidcService,
    private readonly passwords: PasswordService,
  ) {}

  @Public()
  @Get('config')
  authConfig() {
    return {
      devLoginEnabled: this.config.AUTH_DEV_LOGIN,
      googleEnabled: this.google.enabled,
      passwordLoginEnabled: this.config.AUTH_PASSWORD_LOGIN,
      // Sign-in with the resource tracker password (ADR-034); the form then says which password to use.
      trackerSignIn: trackerSettings(this.config).signIn === 'on' ? { emailDomain: this.config.TRACKER_EMAIL_DOMAIN.toLowerCase() } : null,
    };
  }

  /** Password sign-in, the fallback to Google (ADR-015). A temporary password returns a change step, not a session. */
  @Public()
  @RateLimited('auth')
  @Post('password-login')
  @HttpCode(200)
  async passwordLogin(@Body() body: unknown, @ReqMeta() meta: RequestMeta, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (!this.config.AUTH_PASSWORD_LOGIN) throw AppError.notFound('Route');
    this.assertSameOrigin(req);
    const { email, password } = parse(passwordSignInSchema, body);
    const result = await this.passwords.signIn(email, password, meta);
    if (result.kind === 'change') return { passwordChangeRequired: true, changeToken: result.changeToken, email: result.user.email };
    return this.startSession(result.user, res);
  }

  @Public()
  @RateLimited('auth')
  @Post('password/first')
  @HttpCode(200)
  async firstPassword(@Body() body: unknown, @ReqMeta() meta: RequestMeta, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (!this.config.AUTH_PASSWORD_LOGIN) throw AppError.notFound('Route');
    this.assertSameOrigin(req);
    const { changeToken, newPassword } = parse(firstPasswordSchema, body);
    const user = await this.passwords.chooseFirstPassword(changeToken, newPassword, meta);
    return this.startSession(user, res);
  }

  /** Changes one's own password; other sessions end and this browser gets a fresh one. */
  @Authenticated()
  @RateLimited('auth')
  @Post('password')
  @HttpCode(200)
  async changePassword(
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.config.AUTH_PASSWORD_LOGIN) throw AppError.notFound('Route');
    const { currentPassword, newPassword } = parse(changePasswordSchema, body);
    const user = await this.passwords.changeOwn(actor, currentPassword, newPassword, meta);
    return this.startSession(user, res);
  }

  @Public()
  @RateLimited('auth')
  @Post('dev-login')
  @HttpCode(200)
  async devLogin(@Body() body: unknown, @ReqMeta() meta: RequestMeta, @Res({ passthrough: true }) res: Response) {
    if (!this.config.AUTH_DEV_LOGIN) throw AppError.notFound('Route');
    const { email } = parse(devLoginSchema, body);
    const user = await this.auth.devLogin(email, meta);
    return this.startSession(user, res);
  }

  @Public()
  @RateLimited('auth')
  @Get('google')
  async googleStart(@Res() res: Response) {
    const url = await this.google.authorizationUrl();
    // Bind the sign-in to this browser so a callback link cannot be replayed in another one.
    const state = new URL(url).searchParams.get('state') ?? '';
    res.cookie(OIDC_STATE_COOKIE, GoogleOidcService.stateBinding(state), {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'lax',
      path: OIDC_COOKIE_PATH,
      maxAge: 10 * 60 * 1000,
    });
    res.redirect(302, url);
  }

  @Public()
  @RateLimited('auth')
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @ReqMeta() meta: RequestMeta,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const binding = req.cookies?.[OIDC_STATE_COOKIE] as string | undefined;
    res.clearCookie(OIDC_STATE_COOKIE, { path: OIDC_COOKIE_PATH });
    const back = (err?: string) =>
      res.redirect(302, `${this.config.APP_BASE_URL}/auth/callback${err ? `?error=${encodeURIComponent(err)}` : ''}`);
    if (error || !code || !state) return back('google_failed');
    if (!binding || binding !== GoogleOidcService.stateBinding(state)) return back('google_failed');
    try {
      const identity = await this.google.handleCallback(code, state);
      const user = await this.auth.googleLogin(identity, meta);
      await this.startSession(user, res);
      return back();
    } catch (err) {
      return back(err instanceof LoginError ? err.reason : 'google_failed');
    }
  }

  @Public()
  @RateLimited('refresh')
  @NoAuditNeeded('Token renewal every few minutes; covered by the sign-in entry (ADR-014)')
  @Post('refresh')
  @HttpCode(200)
  async refreshSession(@Req() req: Request, @ReqMeta() meta: RequestMeta, @Res({ passthrough: true }) res: Response) {
    this.assertSameOrigin(req);
    const token = req.cookies?.[REFRESH_COOKIE] as string | undefined;
    if (!token) throw AppError.unauthorized('Please sign in.', 'NO_SESSION');
    const outcome = await this.refresh.rotate(token, clientFingerprint(meta.ip, meta.userAgent));
    if (!outcome.ok) {
      if (outcome.reason === 'concurrent') {
        // The old token was already used several times within the grace window (many tabs or reloads at once).
        throw new AppError(409, 'REFRESH_IN_PROGRESS', 'Session is being refreshed in another tab. Please retry.');
      }
      res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
      throw AppError.unauthorized('Your session has ended. Please sign in again.', 'SESSION_ENDED');
    }
    const ended = async (err: unknown): Promise<never> => {
      await this.refresh.revokeFamily(outcome.record.familyId);
      res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
      throw err;
    };
    let user;
    try {
      user = await this.auth.activeUserById(outcome.record.userId, outcome.record.tenantId);
    } catch (err) {
      return ended(err);
    }
    // Deactivated in the tracker, or a different tracker person now has this email: the session ends here
    // even if ending it at the time failed or tracker sign-in was turned on later (security review H2, M2).
    if (await this.auth.trackerAccessEnded(user)) {
      return ended(AppError.unauthorized('Your session has ended. Please sign in again.', 'SESSION_ENDED'));
    }
    const actor = await this.auth.buildActor(user);
    const accessToken = await this.tokens.sign(actor);
    // Signing may have waited out the revocation clock margin: if the person was signed out everywhere
    // meanwhile, this session is no longer valid and the new tokens must not be handed out (review L3).
    if (!(await this.refresh.familyStillValid(outcome.record))) {
      return ended(AppError.unauthorized('Your session has ended. Please sign in again.', 'SESSION_ENDED'));
    }
    res.cookie(REFRESH_COOKIE, outcome.token, this.cookieOptions());
    return { accessToken, user: await this.auth.sessionUser(actor) };
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response, @ReqMeta() meta: RequestMeta) {
    this.assertSameOrigin(req);
    const token = req.cookies?.[REFRESH_COOKIE] as string | undefined;
    const header = req.get('authorization');
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const actor = bearer ? await this.tokens.verify(bearer).catch(() => undefined) : undefined;
    const session = token ? await this.refresh.revokeToken(token) : null;
    // ADR-014: sign-out is audited for the signed-in user, or for the owner of the revoked session.
    if (actor) await this.auth.recordLogout({ tenantId: actor.tenantId, userId: actor.userId, email: actor.email }, meta);
    else if (session) await this.auth.recordLogout({ tenantId: session.tenantId, userId: session.userId, email: null }, meta);
    else markNothingToAudit(); // no session existed, so nothing changed
    res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
    // The file viewing cookie carries this user's identity for up to an hour: end it with the session.
    res.clearCookie(FILE_SESSION_COOKIE, {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      path: FILE_SESSION_COOKIE_PATH,
    });
  }

  @Authenticated()
  @Get('me')
  me(@CurrentActor() actor: Actor): Promise<SessionUser> {
    return this.auth.sessionUser(actor);
  }

  private async startSession(user: { id: string; tenant_id: string; email: string }, res: Response) {
    const actor = await this.auth.buildActor(user);
    const refreshToken = await this.refresh.issue(user.id, user.tenant_id);
    res.cookie(REFRESH_COOKIE, refreshToken, this.cookieOptions());
    return { accessToken: await this.tokens.sign(actor), user: await this.auth.sessionUser(actor) };
  }

  private cookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'lax',
      path: COOKIE_PATH,
      maxAge: this.config.REFRESH_TOKEN_TTL_DAYS * 86400 * 1000,
    };
  }

  /** Cookie-authenticated POSTs must come from the app's own origin (CSRF defence with SameSite=Lax). */
  private assertSameOrigin(req: Request) {
    const origin = req.get('origin');
    if (origin && origin !== new URL(this.config.APP_BASE_URL).origin) {
      throw AppError.forbidden('Request origin is not allowed.');
    }
  }
}
