import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleOidcService, googleProviders } from './google-oidc.service';
import { AuthGuard, PolicyGuard, RateLimitGuard } from './guards';
import { RefreshStore } from './refresh-store';
import { ScopeService } from './scope.service';
import { TokenService } from './token.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    TokenService,
    RefreshStore,
    ScopeService,
    GoogleOidcService,
    ...googleProviders,
    AuthGuard,
    PolicyGuard,
    RateLimitGuard,
  ],
  exports: [AuthService, TokenService, RefreshStore, ScopeService, AuthGuard, PolicyGuard, RateLimitGuard],
})
export class IamModule {}
