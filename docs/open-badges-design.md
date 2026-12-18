# Open Badges 3.0: design for the extension

Status: **design only, nothing here is built.** For the product owner and the engineers who would build it
(master spec section 12.2, ADR-018).

## 1. Why

Today a certificate is a PDF and a public check page on the SkillForge server. That proves a pass to anyone who opens
the page, but the person cannot carry the certificate into other tools. **Open Badges 3.0** (1EdTech) is the common
format for that: a digital credential the person keeps in a wallet or profile (for example a learning record or a
professional network), and anyone can check it without asking SkillForge, as long as the issuer's public key can be
found.

Open Badges 3.0 credentials are **W3C Verifiable Credentials**: a JSON document, signed with the issuer's private key.

## 2. What exists today

- `OpenBadgeV3Exporter` in `apps/api/src/modules/certificates/exporters.ts` builds an **unsigned** Open Badges 3.0
  credential from a certificate: the Verifiable Credentials 2.0 and Open Badges 3.0 contexts, `id` =
  `urn:uuid:<certificate number>`, the issuer (the server's address and the company name), `validFrom` /
  `validUntil`, the achievement (course and version, with the pass mark as criteria) and the verification page as
  evidence. The person is identified **by name only**; the email and employee code stay inside the company.
- It has unit tests, but no route, screen or setting uses it.
- The `certificates` table already has a `format` column that allows `OPEN_BADGE_V3`, and a `credential_uuid` that
  is stable and public.
- Certificates are signed today with an HMAC secret (`CERT_SIGNING_SECRET`). HMAC is symmetric: only the server can
  check it. Open Badges needs a public key that others can use.

## 3. Proposed design

### 3.1 Issuer key: Ed25519

- One **Ed25519** key pair per company, made on first use, with a short key id (for example `key-2027-01`).
- The private key is encrypted at rest with a new server setting `BADGE_KEY_ENCRYPTION_SECRET` (AES-256-GCM), like
  other secrets; it is never shown, exported or logged. The public key is stored in clear.
- **Rotation**: a Super Admin can make a new key. Old keys stay published (marked retired) so credentials signed
  with them still check out. A key that leaked is marked **compromised**; credentials signed with it then fail
  checks and must be issued again.
- Why Ed25519: small keys and signatures, fast, and supported by the Data Integrity `eddsa-rdfc-2022` suite and by
  JSON Web Tokens (`EdDSA`).

### 3.2 Issuer identity: an HTTPS issuer profile (recommended), not a DID

Two ways to say who the issuer is:

| | HTTPS issuer profile | DID (`did:web`) |
|---|---|---|
| Issuer id | `https://<SERVER_NAME>/badges/issuer` | `did:web:<SERVER_NAME>` |
| Key published at | the profile JSON, which lists the public keys | `https://<SERVER_NAME>/.well-known/did.json` |
| Wallet support | broad for Open Badges 3.0 | growing; some verifiers need it |
| Effort | one public JSON route | one public JSON route in the DID document format |

**Recommendation**: start with the HTTPS issuer profile, served from the existing public route area with no sign-in
(like `/verify`). `did:web` can be added later for the same keys, because it is just a second way to publish them.

**Important**: both depend on the server name. If the server name changes (runbook: "Change the server name"),
credentials issued before then can no longer find the issuer. The design keeps the old name answering, or asks the
company to choose a permanent name before turning badges on (see open questions).

### 3.3 Signing: Data Integrity proof (recommended) or JWT

| | Data Integrity proof (`eddsa-rdfc-2022`) | JSON Web Token (VC-JWT, `EdDSA`) |
|---|---|---|
| What the person gets | the credential JSON with a `proof` block | a compact signed token, or the JSON inside it |
| Open Badges 3.0 | allowed; most common in Open Badges tools | allowed |
| Work for us | needs JSON-LD canonicalisation (RDF dataset canonicalisation) with a maintained library, and the context files kept locally so signing never fetches from the internet | `jose` is already a dependency; no canonicalisation |
| Can be baked into a picture (PNG/SVG) | yes | yes |

**Recommendation**: Data Integrity proof, because it is what most Open Badges 3.0 wallets and validators expect.
If the canonicalisation library turns out to be a burden, JWT is the fallback, with `jose`.

Signing happens **at download time**, from the stored certificate payload, not at issue time. The stored record and
the HMAC signature stay as they are, so turning badges on or off changes nothing for existing certificates.

### 3.4 Revocation and expiry: Bitstring Status List

- Each company gets a **status list**: a compressed list of bits, one per credential, published as a signed
  credential at a public address, for example `https://<SERVER_NAME>/badges/status/1`.
- Each badge carries a `credentialStatus` entry with its position (`statusListIndex`) and purpose `revocation`.
- Revoking a certificate (the existing **Revoke** button) flips its bit. The list is rebuilt and signed again by the
  worker within a minute (an outbox event, like webhooks). Expiry needs no bit: `validUntil` is in the credential.
- Positions are given out at random from a large list (at least 131,072 entries, as the standard recommends) so the
  list does not reveal how many certificates a company issues.
- The existing public check page keeps working and stays the simplest check for people without a wallet.

### 3.5 Who the badge is about

Today the credential names the person in clear text. Options:
- **Name in clear** (today): simple, readable, but anyone holding the badge sees the name. That is the point of a
  badge, so this is the default.
- **Hashed email** (`identityHash` with a salt): lets a verifier check "this badge belongs to the email address I was
  given" without the email being in the badge. Needs the person's agreement, because a hash of a known email can be
  guessed.

## 4. What changes

**Database** (a new append-only migration):
- `badge_issuer_keys`: `id`, `tenant_id`, `key_id`, `public_key_multibase`, `private_key_encrypted`, `status`
  (`ACTIVE`, `RETIRED`, `COMPROMISED`), `created_at`, `retired_at`, `created_by`.
- `badge_status_lists`: `id`, `tenant_id`, `list_number`, `size`, `bits` (compressed), `signed_credential` (JSON),
  `updated_at`.
- `certificates`: add `status_list_id` and `status_list_index` (null until a badge is first downloaded).
- Company setting: `badges_enabled` (off by default).

**API** (new routes, all in the generated [OpenAPI document](openapi.yaml) once built):
- `GET /api/v1/certificates/{id}/badge`: the signed Open Badges 3.0 credential (`application/ld+json`) for the owner,
  their manager and admins, like the PDF. Audited as a download.
- Public, no sign-in, rate limited: `GET /badges/issuer` (issuer profile with public keys) and
  `GET /badges/status/{n}` (the status list credential).
- Super Admin: create, retire or mark compromised an issuer key; turn badges on or off. All audited.

**Worker**: rebuild and sign the status list after `certificate.revoked` events.

**Web**:
- **My certificates** and the course details drawer: **Download badge** next to **Download PDF**, plus a short
  explanation of how to add it to a wallet.
- **Integrations & Retention**: a **Badges** panel for Super Admins: on/off, the issuer name and address, the keys
  with their status, and **Make a new key**.

**Operations**: the runbook gains the new setting, key rotation steps, and what to do if a key leaks. Backups must
include the key table; losing it means new badges cannot be signed with the old key (old ones still check out
while the public key is published).

## 5. Open questions for the product owner

1. **Do people need badges outside the company?** If certificates are only for internal use, the public check page is
   enough and this work can wait.
2. **Name in clear, or hashed email?** (section 3.5)
3. **Permanent server name**: will the company commit to the current server name, or a dedicated one such as
   `badges.<company domain>`, for as long as badges must stay checkable?
4. **One issuer per company, or one for the whole SkillForge server?** One per company is the default here.
5. **Which wallets matter?** The answer decides Data Integrity versus JWT (section 3.3) and whether `did:web` is
   needed now.
6. **Expired certificates**: should an expired certificate still be downloadable as a badge (showing its end date),
   or only valid ones?
7. **Old certificates**: offer badges for certificates issued before the feature is turned on? The design allows it,
   since signing happens at download time.
8. **Images**: should the badge carry a picture (course or company logo baked into a PNG or SVG)? That needs an image
   per course or a company default.
