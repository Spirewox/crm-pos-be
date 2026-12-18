import { createHash, randomBytes } from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  DEVICE_KEY_TYPE,
  deviceKeyCredentialId,
  deviceKeyObject,
  isDeviceKeyAssertion,
  verifyDeviceKeySignature,
  type DeviceKeyAssertion,
} from './device-key';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_TTL_MS = 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Ids tills made for themselves before the backend issued them ("dev-" plus 8 characters). */
export const isLegacyDeviceId = (id: string) => /^dev-/.test(id);

type DeviceDoc = {
  _id: Types.ObjectId;
  device_id: string;
  hub: Types.ObjectId;
  label?: string;
  last_seen?: Date;
  bound_at?: Date;
  credential_id?: string;
  public_key?: string;
  sign_count?: number;
  transports?: string[];
  revoked?: boolean;
  credential_device_type?: string;
  credential_backed_up?: boolean;
  /** 'device-key' for the Android app's key (./device-key.ts); unset or 'passkey' for WebAuthn. */
  key_type?: string;
  /** Web tills: the WebCrypto key that signs device sync tokens. */
  sync_public_key?: string;
  save: () => Promise<unknown>;
};

/** A sign-in proof: a WebAuthn assertion (passkey tills) or a device-key signature (Android app tills). */
export type TillAssertion = AuthenticationResponseJSON | DeviceKeyAssertion;

type CodeDoc = {
  code_hash: string;
  hub: Types.ObjectId;
  label?: string;
  expires_at: Date;
  used_at?: Date;
  created_by?: string;
  save: () => Promise<unknown>;
};

@Injectable()
export class PosPasskeyService {
  constructor(
    @InjectModel('PosDevice') private readonly deviceModel: Model<DeviceDoc>,
    @InjectModel('PosEnrollmentCode') private readonly codeModel: Model<CodeDoc>,
    @InjectModel('PosTillSequence') private readonly sequenceModel: Model<{ value: number }>,
    @InjectModel('PosWebauthnChallenge') private readonly challengeModel: Model<any>,
  ) {}

  /**
   * The lowest "Till N" no active till at this location is using. Revoked tills free their
   * number for the next registration; their own records keep the old label for history.
   * A till re-registering at the same location keeps its number while nobody else holds it.
   * Call inside the location's till lock (see enroll) so two registrations cannot take the same number.
   */
  private async tillLabel(hub: Types.ObjectId, existing: DeviceDoc | null, session?: ClientSession) {
    const others = await this.deviceModel
      .find({ hub, revoked: { $ne: true }, ...(existing ? { device_id: { $ne: existing.device_id } } : {}) }, null, { session })
      .lean();
    const taken = new Set(others.map((device) => /^Till ([1-9]\d*)$/.exec(device.label || '')?.[1]).filter(Boolean).map(Number));
    const kept = existing && String(existing.hub) === String(hub) ? /^Till ([1-9]\d*)$/.exec(existing.label || '')?.[1] : undefined;
    if (kept && !taken.has(Number(kept))) return existing!.label!;
    let number = 1;
    while (taken.has(number)) number++;
    return `Till ${number}`;
  }

  /** Runs `work` in a transaction that holds this location's till lock, so numbering is race-free. */
  private async withTillLock<T>(hub: Types.ObjectId, work: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.deviceModel.db.transaction(async (session) => {
      // Touching the location's record makes concurrent registrations conflict; one retries.
      await this.sequenceModel.findOneAndUpdate({ _id: hub }, { $inc: { value: 1 } }, { upsert: true, session });
      return work(session);
    });
  }

  private rpID() {
    if (process.env.POS_RP_ID) return process.env.POS_RP_ID;
    const origin = (process.env.POS_FE_ORIGIN || 'http://localhost:3477').split(',')[0].trim();
    return new URL(origin).hostname;
  }

  private origins() {
    if (process.env.POS_ORIGIN) {
      return process.env.POS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return (process.env.POS_FE_ORIGIN || 'http://localhost:3477')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  hashCode(code: string) {
    return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
  }

  generateCode() {
    const bytes = randomBytes(8);
    return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  }

  codeExpiry() {
    return new Date(Date.now() + CODE_TTL_MS);
  }

  async deviceStatus(deviceId?: string) {
    const id = String(deviceId || '').trim();
    if (!id) return { registered: false, passkey: false };
    const device = await this.deviceModel.findOne({ device_id: id, revoked: { $ne: true } }).lean();
    if (!device) return { registered: false, passkey: false };
    // `passkey` means "unlocks with a key", whichever kind, so older clients still ask for one.
    const keyed = Boolean(device.credential_id && device.public_key);
    return {
      registered: true,
      passkey: keyed,
      ...(keyed
        ? {
            keyType:
              device.key_type === DEVICE_KEY_TYPE ? DEVICE_KEY_TYPE : 'passkey',
          }
        : {}),
    };
  }

  private async liveCode(code: string) {
    const row = await this.codeModel.findOne({ code_hash: this.hashCode(code), used_at: null });
    if (!row || row.expires_at.getTime() < Date.now()) {
      throw new ForbiddenException('That registration code is not valid');
    }
    return row;
  }

  private async claimCode(code: string) {
    const now = new Date();
    const row = await this.codeModel.findOneAndUpdate(
      { code_hash: this.hashCode(code), used_at: null, expires_at: { $gt: now } },
      { $set: { used_at: now } },
      { returnDocument: 'after' },
    );
    if (!row) throw new ForbiddenException('That registration code is not valid');
    return row;
  }

  private async saveChallenge(deviceId: string, kind: 'registration' | 'authentication' | 'sync', challenge: string, replaces?: string) {
    const expires_at = new Date(Date.now() + CHALLENGE_TTL_MS);
    await this.challengeModel.findOneAndUpdate(
      { device_id: deviceId, kind },
      replaces ? { $set: { challenge, expires_at, replaces } } : { $set: { challenge, expires_at }, $unset: { replaces: '' } },
      { upsert: true },
    );
  }

  private async takeChallenge(deviceId: string, kind: 'registration' | 'authentication') {
    return (await this.takeChallengeRow(deviceId, kind)).challenge;
  }

  private async takeChallengeRow(deviceId: string, kind: 'registration' | 'authentication' | 'sync') {
    const row = await this.challengeModel.findOneAndDelete({ device_id: deviceId, kind });
    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      throw new ForbiddenException('The till unlock expired. Try again.');
    }
    return { challenge: String(row.challenge), replaces: row.replaces ? String(row.replaces) : undefined };
  }

  /**
   * Starts registration. With `issueId`, the backend chooses the till's id: a till that is
   * already on record (re-registering after a revoke) keeps its id so its history stays linked;
   * any other till gets a new one. The till must use the returned `deviceId` from here on.
   * A till still on an old locally made `dev-` id always gets a new one, since every sale
   * reference starts with the till id; its old record is retired when the registration completes.
   * Without `issueId` (older app versions) the till's own id is used, as before.
   */
  async registrationOptions(deviceId: string, code: string, issueId = false) {
    const requested = deviceId.trim();
    if (!requested && !issueId) throw new BadRequestException('deviceId is required');
    const row = await this.liveCode(code);
    const known = requested ? await this.deviceModel.findOne({ device_id: requested }).lean() : null;
    if (known && !known.revoked && String(known.hub) !== String(row.hub)) {
      throw new ForbiddenException('This till is already registered to another location');
    }
    const legacy = issueId && isLegacyDeviceId(requested);
    const id = (known && !legacy) || !issueId ? requested : await this.newDeviceId();
    const replaces = legacy && known ? requested : undefined;
    const options = await generateRegistrationOptions({
      rpName: 'SalesOS POS',
      rpID: this.rpID(),
      userName: id,
      userID: Buffer.from(id),
      userDisplayName: row.label || 'Store till',
      attestationType: 'none',
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'discouraged',
        requireResidentKey: false,
        userVerification: 'required',
      },
      preferredAuthenticatorType: 'localDevice',
      timeout: 60000,
    });
    await this.saveChallenge(id, 'registration', options.challenge, replaces);
    return { options, deviceId: id };
  }

  /** A new till id: 8 random letters and digits, no prefix, never one already on record. */
  private async newDeviceId() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join('');
      // Old "dev-" tills use the rest of their id as their sale reference prefix, so that is taken too.
      if (!(await this.deviceModel.exists({ device_id: { $in: [id, `dev-${id}`] } }))) return id;
    }
    throw new ServiceUnavailableException('Could not choose a till id. Try again.');
  }

  async enroll(input: {
    deviceId: string;
    code: string;
    label?: string;
    response?: RegistrationResponseJSON;
    /** Android app tills: the device's public key and its signature over the registration challenge. */
    deviceKey?: { publicKey?: unknown; signature?: unknown };
  }) {
    const id = input.deviceId.trim();
    if (!id) throw new BadRequestException('deviceId is required');
    if (!input.response && !input.deviceKey) {
      throw new BadRequestException('A passkey or device key is required');
    }
    const row = await this.liveCode(input.code);
    const { challenge: expectedChallenge, replaces } = await this.takeChallengeRow(id, 'registration');
    const key = input.deviceKey
      ? this.verifyDeviceKeyRegistration(id, expectedChallenge, input.deviceKey)
      : await this.verifyPasskeyRegistration(
          input.response!,
          expectedChallenge,
        );
    const now = new Date();
    const existing = await this.deviceModel.findOne({ device_id: id });
    if (existing && !existing.revoked && String(existing.hub) !== String(row.hub)) {
      throw new ForbiddenException('This till is already registered to another location');
    }
    const claimed = await this.claimCode(input.code);
    const doc = await this.withTillLock(claimed.hub, async (session) => {
      // The old record of a till that was given a new id: retired first, so its number is free.
      const retired = replaces && replaces !== id
        ? await this.deviceModel.findOneAndUpdate(
          { device_id: replaces, hub: claimed.hub },
          { $set: { revoked: true, replaced_by: id } },
          { returnDocument: 'before', session },
        ).lean()
        : null;
      const fields = {
        hub: claimed.hub,
        label: await this.tillLabel(claimed.hub, existing ?? (retired ? { ...retired, device_id: id } : null), session),
        last_seen: now,
        ...key,
        revoked: false,
      };
      return existing
        ? this.deviceModel.findOneAndUpdate({ device_id: id }, { $set: fields }, { returnDocument: 'after', session })
        : (await this.deviceModel.create([{ device_id: id, bound_at: now, ...fields }], { session }))[0];
    });
    // Assertions started for the old credential cannot survive re-enrollment.
    await this.challengeModel.deleteMany({ device_id: id, kind: 'authentication' });
    return {
      deviceId: id,
      hubId: String(claimed.hub),
      credentialId: key.credential_id,
      label: doc?.label,
    };
  }

  private async verifyPasskeyRegistration(
    response: RegistrationResponseJSON,
    expectedChallenge: string,
  ) {
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: this.origins(),
        expectedRPID: this.rpID(),
        requireUserVerification: true,
      });
    } catch {
      throw new ForbiddenException('This till could not be registered');
    }
    if (!verification.verified) {
      throw new ForbiddenException('This till could not be registered');
    }
    const credential = verification.registrationInfo.credential;
    return {
      key_type: 'passkey',
      credential_id: credential.id,
      public_key: isoBase64URL.fromBuffer(credential.publicKey),
      sign_count: credential.counter,
      transports: credential.transports,
      credential_device_type: verification.registrationInfo.credentialDeviceType,
      credential_backed_up: verification.registrationInfo.credentialBackedUp,
    };
  }

  private verifyDeviceKeyRegistration(
    deviceId: string,
    challenge: string,
    deviceKey: { publicKey?: unknown; signature?: unknown },
  ) {
    const publicKey = deviceKey.publicKey;
    if (typeof publicKey !== 'string' || !deviceKeyObject(publicKey)) {
      throw new BadRequestException('The device key is not valid');
    }
    if (
      !verifyDeviceKeySignature(
        publicKey,
        'register',
        deviceId,
        challenge,
        deviceKey.signature,
      )
    ) {
      throw new ForbiddenException('This till could not be registered');
    }
    return {
      key_type: DEVICE_KEY_TYPE,
      credential_id: deviceKeyCredentialId(publicKey),
      public_key: publicKey,
      sign_count: 0,
      transports: undefined,
      credential_device_type: DEVICE_KEY_TYPE,
      credential_backed_up: false,
    };
  }

  async authenticationOptions(deviceId: string) {
    const id = deviceId.trim();
    const device = await this.deviceModel.findOne({ device_id: id, revoked: { $ne: true } }).lean();
    if (!device) throw new ForbiddenException('This till is not registered');
    if (!device.credential_id || !device.public_key) return { legacy: true as const };
    if (device.key_type === DEVICE_KEY_TYPE) {
      const challenge = randomBytes(32).toString('base64url');
      await this.saveChallenge(id, 'authentication', challenge);
      return { legacy: false as const, deviceKey: true as const, challenge };
    }
    const options = await generateAuthenticationOptions({
      rpID: this.rpID(),
      allowCredentials: [{ id: device.credential_id, transports: device.transports }],
      userVerification: 'required',
      timeout: 60000,
    });
    await this.saveChallenge(id, 'authentication', options.challenge);
    return { legacy: false as const, options };
  }

  /**
   * The key a till signs device sync tokens with: a web till's registered sync key, else an
   * app till's device key. Passkey tills without a sync key have none.
   */
  private syncKeyOf(device: Pick<DeviceDoc, 'key_type' | 'public_key' | 'sync_public_key'>) {
    if (device.sync_public_key) return device.sync_public_key;
    return device.key_type === DEVICE_KEY_TYPE ? device.public_key ?? null : null;
  }

  /** A one-use challenge for a device sync token (see device-key.ts, purpose `sync`). */
  async syncOptions(deviceId: string) {
    const id = deviceId.trim();
    const device = id ? await this.deviceModel.findOne({ device_id: id, revoked: { $ne: true } }).lean() : null;
    if (!device) throw new ForbiddenException('This till is not registered');
    if (!this.syncKeyOf(device)) throw new ForbiddenException('This till has no sync key');
    const challenge = randomBytes(32).toString('base64url');
    await this.saveChallenge(id, 'sync', challenge);
    return { challenge };
  }

  /** Checks a sync signature over the till's latest sync challenge (spent either way). Returns the till. */
  async verifySyncSignature(deviceId: string, signature: unknown) {
    const id = deviceId.trim();
    const device = id ? await this.deviceModel.findOne({ device_id: id, revoked: { $ne: true } }) : null;
    if (!device) throw new ForbiddenException('This till is not registered');
    const key = this.syncKeyOf(device);
    if (!key) throw new ForbiddenException('This till has no sync key');
    const { challenge } = await this.takeChallengeRow(id, 'sync');
    if (!verifyDeviceKeySignature(key, 'sync', id, challenge, signature)) {
      throw new ForbiddenException('This till could not be verified for sync');
    }
    device.last_seen = new Date();
    await device.save();
    return device;
  }

  /** A web till registers (or replaces) the WebCrypto key it signs sync tokens with. */
  async registerSyncKey(deviceId: string, hubId: string, publicKey: unknown) {
    if (typeof publicKey !== 'string' || !deviceKeyObject(publicKey)) {
      throw new BadRequestException('The sync key is not valid');
    }
    const device = await this.deviceModel.findOneAndUpdate(
      { device_id: deviceId, hub: new Types.ObjectId(hubId), revoked: { $ne: true } },
      { $set: { sync_public_key: publicKey } },
      { returnDocument: 'after' },
    );
    if (!device) throw new ForbiddenException('This till is not registered');
    return { ok: true as const };
  }

  async verifyAssertion(deviceId: string, response: TillAssertion) {
    const device = await this.deviceModel.findOne({ device_id: deviceId, revoked: { $ne: true } });
    if (!device) throw new ForbiddenException('This till is not registered');
    if (!device.credential_id || !device.public_key) return device;
    if (!response) throw new ForbiddenException('This till must be unlocked with its passkey');
    const expectedChallenge = await this.takeChallenge(deviceId, 'authentication');
    if (device.key_type === DEVICE_KEY_TYPE) {
      // A passkey assertion can't unlock a device-key till, nor the other way round.
      if (
        !isDeviceKeyAssertion(response) ||
        !verifyDeviceKeySignature(
          device.public_key,
          'unlock',
          deviceId,
          expectedChallenge,
          response.signature,
        )
      ) {
        throw new ForbiddenException('This till could not be unlocked');
      }
      device.last_seen = new Date();
      await device.save();
      return device;
    }
    if (isDeviceKeyAssertion(response)) {
      throw new ForbiddenException('This till could not be unlocked');
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: this.origins(),
        expectedRPID: this.rpID(),
        requireUserVerification: true,
        credential: {
          id: device.credential_id,
          publicKey: isoBase64URL.toBuffer(device.public_key),
          counter: device.sign_count || 0,
          transports: device.transports,
        },
      });
    } catch {
      throw new ForbiddenException('This till could not be unlocked');
    }
    if (!verification.verified) throw new ForbiddenException('This till could not be unlocked');
    device.sign_count = verification.authenticationInfo.newCounter;
    device.last_seen = new Date();
    await device.save();
    return device;
  }
}
