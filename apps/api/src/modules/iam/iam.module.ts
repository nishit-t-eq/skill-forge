import { Global, Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { TRACKER_CLIENT, TrackerClient } from '../integrations/tracker/tracker-client';
import { trackerSettings } from '../integrations/tracker/tracker-settings';
import { AccessRevocation } from './access-revocation';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleOidcService, googleProviders } from './google-oidc.service';
import { PasswordService } from './password.service';
import { ApiKeyAuthenticator } from './api-key-auth';
import { AuthGuard, PolicyGuard, RateLimitGuard } from './guards';
import { RefreshStore } from './refresh-store';
import { ScopeService } from './scope.service';
import { TokenService } from './token.service';
import { UserPasswordController } from './user-password.controller';

@Global()
@Module({
  controllers: [AuthController, UserPasswordController],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    AccessRevocation,
    RefreshStore,
    ScopeService,
    GoogleOidcService,
    ...googleProviders,
    ApiKeyAuthenticator,
    AuthGuard,
    PolicyGuard,
    RateLimitGuard,
    { provide: TRACKER_CLIENT, inject: [CONFIG], useFactory: (config: AppConfig) => TrackerClient.fromSettings(trackerSettings(config)) },
  ],
  exports: [TRACKER_CLIENT, AccessRevocation, AuthService, PasswordService, TokenService, RefreshStore, ScopeService, ApiKeyAuthenticator, AuthGuard, PolicyGuard, RateLimitGuard],
})
export class IamModule {}
