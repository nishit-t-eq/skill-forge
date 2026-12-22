import { readFileSync } from 'node:fs';
import { directoryPersonFromGoogle, type DirectoryPerson } from '@skillforge/shared';
import { importPKCS8, SignJWT } from 'jose';
import { DIRECTORY_SCOPE } from './directory-settings';

/** Where the people come from. Tests use a fake; production reads the Google directory. */
export interface DirectorySource {
  listPeople(domain: string): Promise<DirectoryPerson[]>;
}

/** A failure the admin can act on; the message is shown on the screen and in the worker log. */
export class DirectoryError extends Error {}

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const USERS_URL = 'https://admin.googleapis.com/admin/directory/v1/users';
const PAGE_SIZE = 500;
const MAX_PAGES = 200; // 100,000 people
const TIMEOUT_MS = 30_000;
const RETRIES = 3;

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

type Fetch = typeof fetch;

function readKey(path: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new DirectoryError(`The key file ${path} cannot be read or is not a JSON key. Download a new JSON key for the service account.`);
  }
  const k = parsed as Partial<ServiceAccountKey> & { type?: string };
  if (k.type !== 'service_account' || typeof k.client_email !== 'string' || typeof k.private_key !== 'string') {
    throw new DirectoryError(`The key file ${path} is not a service account key. Download a JSON key for the service account.`);
  }
  return { client_email: k.client_email, private_key: k.private_key, token_uri: k.token_uri };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads people from the Google Admin SDK Directory API with a service account and domain-wide
 * delegation (read-only scope). Plain HTTPS: the signed assertion is made with `jose`, already used
 * for Google sign-in. The key is read from its file at each run and never logged.
 */
export class GoogleDirectoryClient implements DirectorySource {
  constructor(
    private readonly keyFile: string,
    private readonly adminEmail: string,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  async listPeople(domain: string): Promise<DirectoryPerson[]> {
    const token = await this.accessToken();
    const people: DirectoryPerson[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ domain, maxResults: String(PAGE_SIZE), projection: 'full', orderBy: 'email' });
      if (pageToken) params.set('pageToken', pageToken);
      const body = (await this.call(`${USERS_URL}?${params}`, { headers: { authorization: `Bearer ${token}` } }, 'directory')) as {
        users?: unknown[];
        nextPageToken?: string;
      };
      for (const raw of body.users ?? []) {
        const p = directoryPersonFromGoogle(raw);
        if (p) people.push(p);
      }
      pageToken = body.nextPageToken;
      if (!pageToken) return people;
    }
    throw new DirectoryError('The directory has more people than SkillForge reads in one run (100,000). Limit GOOGLE_DIRECTORY_ORG_UNITS.');
  }

  private async accessToken(): Promise<string> {
    const key = readKey(this.keyFile);
    let signingKey;
    try {
      signingKey = await importPKCS8(key.private_key, 'RS256');
    } catch {
      throw new DirectoryError('The private key in the key file cannot be read. Download a new JSON key for the service account.');
    }
    // Always Google's token address: a changed key file must not send the signed assertion elsewhere.
    const aud = TOKEN_URI;
    const assertion = await new SignJWT({ scope: DIRECTORY_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(key.client_email)
      .setSubject(this.adminEmail)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(signingKey);
    const body = (await this.call(
      aud,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      },
      'token',
    )) as { access_token?: string };
    if (!body.access_token) throw new DirectoryError('Google did not return an access token. Try again later.');
    return body.access_token;
  }

  /** One HTTPS call with a time limit; retries Google's "too many requests" and server errors. */
  private async call(url: string, init: RequestInit, kind: 'token' | 'directory'): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        if (attempt < RETRIES) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new DirectoryError('Google could not be reached. Check that the server can open HTTPS connections to googleapis.com.');
      }
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw await explain(res, kind);
    }
  }
}

async function explain(res: Response, kind: 'token' | 'directory'): Promise<DirectoryError> {
  let code = '';
  try {
    const body = (await res.json()) as { error?: string | { status?: string; message?: string } };
    code = typeof body.error === 'string' ? body.error : (body.error?.status ?? '');
  } catch {
    // not JSON
  }
  if (kind === 'token') {
    if (code === 'unauthorized_client') {
      return new DirectoryError('Domain-wide delegation is not granted: in the Google Admin console, allow the service account client ID the read-only directory scope.');
    }
    if (code === 'invalid_grant') {
      return new DirectoryError('Google refused the sign-in: check GOOGLE_DIRECTORY_ADMIN_EMAIL is an active Workspace admin and the server clock is right.');
    }
    return new DirectoryError(`Google refused the service account (${res.status}${code ? ` ${code}` : ''}). Check the key file is current.`);
  }
  if (res.status === 429) return new DirectoryError('Google limit reached (too many requests). The next run will try again.');
  if (res.status === 403) {
    return new DirectoryError('Google denied access to the directory: check the Admin SDK API is turned on for the project and the admin can read users.');
  }
  if (res.status === 400 || res.status === 404) return new DirectoryError('Google did not find the domain. Check GOOGLE_HOSTED_DOMAIN.');
  return new DirectoryError(`Google answered ${res.status} while reading the directory. Try again later.`);
}
