import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

import type { CommandContext, JsonValue, OursClient } from '@ours.network/sdk';

import {
  FileMimeSchema,
  FileNameSchema,
  isStandardRoomIdentityName,
  MAX_EXTERNAL_INVITE_BYTES,
  MAX_FILE_BYTES,
  sdkIdentityNameError,
} from './contracts.ts';
import type { AgentAddress } from '@ours.network/sdk/agents';
import { identityAddress, parseIdentityAddress } from './ours-address.ts';
import { SHARED_ROOM_COMMANDS } from './command-names.ts';
import { traced, type OperationTrace } from './diagnostics.ts';
import { ROOM_RPC_METHODS, PRIVATE_ROOM_RPC_METHODS } from './openapi.ts';
import type { OursRuntimeClientFactory } from './ours-runtime.ts';
import type { RoomOwnerLedger } from './room-owners.ts';

export type InviteMode = 'one_time' | 'public';
/** Finite diagnostic names of the SDK calls a room packet makes. */
export type SdkOperation =
  | 'choose_identity' | 'list_contacts' | 'list_invites' | 'generate_invite' | 'add_contact' | 'revoke_invite'
  | 'register_commands' | 'list_incoming_messages' | 'get_messages' | 'get_history_item' | 'list_incoming_files'
  | 'fetch_file' | 'get_files' | 'send_message' | 'send_file' | 'remove_contact';
export type RelayStatus = 'queued' | 'send_failed';
type IncomingFileMeta = Awaited<ReturnType<OursClient['listIncomingFiles']>>[number];
type HistoryMessage = NonNullable<Awaited<ReturnType<OursClient['getHistoryItem']>>>;
type ReceivedFile = Awaited<ReturnType<OursClient['getFiles']>>['files'][number];
type SendOutcome = Awaited<ReturnType<OursClient['sendMessage']>>;
type FileSendOutcome = Awaited<ReturnType<OursClient['sendFile']>>;

export interface ReplyReference {
  wire_id: string;
  sentence?: number;
}

export interface InboxItem {
  msg_id: number;
  sender_id: string;
  sender_name: string;
  text: string;
  date: string;
  wire_id: string;
  reply_to: ReplyReference | null;
}

export interface FileInboxItem {
  file_id: number;
  sender_id: string;
  sender_name: string;
  filename: string;
  mime: string;
  data: Buffer;
  date: string;
  wire_id: string;
  reply_to: ReplyReference | null;
}

export interface RoomRuntimeCommandHandlers {
  consumerCommands?: Array<{ name: string; description: string; input_schema: Record<string, JsonValue>; handler(input: JsonValue, context: Readonly<CommandContext>): Promise<JsonValue> }>;
  shouldPause?(): Promise<boolean>;
  sharedCommand?(name: typeof SHARED_ROOM_COMMANDS[number], input: JsonValue, context: Readonly<CommandContext>): Promise<JsonValue>;
  startThread?(input: JsonValue, context: Readonly<CommandContext>): Promise<JsonValue>;
  listMembers(
    input: JsonValue,
    context: Readonly<CommandContext>,
  ): JsonValue | Promise<JsonValue>;
  removeMember(
    input: JsonValue,
    context: Readonly<CommandContext>,
  ): JsonValue | Promise<JsonValue>;
}

export interface RoomContact {
  name: string;
  principalName?: string;
  address: string;
  accepted_via_invite_id?: string;
}

export interface RoomPacket {
  readonly name: string;
  readonly cid: string;
  readonly agentId: string;
  /** `<agentId>@<principalCid>`: what the room is, whatever its name. */
  readonly address: string;
  /** Prove and restore this packet's exact persisted daemon identity lease. */
  rebind(): Promise<{ name: string; cid: string; status: 'rebound' }>;
  mintInvite(mode: InviteMode): Promise<{ blob: string; invite_id: string; reusable: boolean }>;
  addContact(invite: string): Promise<{
    invite_id: string;
    address: string;
    inviter_name: string;
    pending_name: string;
  }>;
  revokeInvite(inviteId: string): Promise<{ revoked: boolean }>;
  listInvites(): Array<{ invite_id: string; mode: InviteMode }>;
  /** Whether contact records carry authenticated core invite provenance. */
  readonly supportsInviteProvenance: boolean;
  listContacts(): RoomContact[];
  listLocalPeers(): Promise<Array<{ name: string; principal_name?: string; address: string }>>;
  /** Reconcile only contacts before retry-sensitive removal work. */
  refreshContacts(): Promise<void>;
  /** Replace the room identity's public catalog with the bounded cowork command set. */
  registerRuntimeCommands?(handlers: RoomRuntimeCommandHandlers): Promise<void>;
  /** Consume leading typed rows with one SDK reader; handlers acquire their own room locks. */
  drainRuntimeCommands?(onUnexpected: (item: InboxItem) => Promise<void>): Promise<void>;
  listUnreadMessages(limit: number): Promise<InboxItem[]>;
  acknowledgeMessage(expected: InboxItem, onUnexpected: (item: InboxItem) => Promise<void>): Promise<void>;
  listUnreadFiles(limit: number): Promise<FileInboxItem[]>;
  acknowledgeFile(expected: FileInboxItem): Promise<void>;
  send(contactAddress: string, body: string, replyTo?: ReplyReference): Promise<{ status: RelayStatus; wire_id?: string }>;
  sendFile(contactAddress: string, filename: string, mime: string, data: Buffer, replyTo?: ReplyReference): Promise<{ status: RelayStatus; wire_id?: string }>;
  removeContact(contactAddress: string): Promise<{
    status: RelayStatus;
    notified: boolean;
    key_material_retained: true;
  }>;
}

export interface PacketRegistryOptions {
  fs?: typeof fs;
  log?: (...parts: unknown[]) => void;
  onNotify?: (roomId: string, event: string) => void | Promise<void>;
  onResourceHealth?: (roomId: string, healthy: boolean, pending?: boolean) => void;
  rebindSleep?: (ms: number) => Promise<void>;
  rebindRandom?: () => number;
  /** Durable V1 owner IDs; absent for legacy local-PID daemon selection. */
  owners?: RoomOwnerLedger;
  /** Opt-in diagnostics: one span per concrete SDK call; absent in normal operation. */
  trace?: OperationTrace;
}

export class LegacyCoworkStateError extends Error {
  constructor(roomId: string) {
    super(
      `room "${roomId}" uses the pre-1.0 custom packet format and cannot be opened by the standard ours SDK runtime; ` +
      'back it up with the old release, recreate the room for cowork 1.0, and re-invite its participants',
    );
    this.name = 'LegacyCoworkStateError';
  }
}

/** Exact SDK proof that the requested contact is already absent. */
export class ContactAlreadyAbsentError extends Error {
  readonly contactAddress: string;

  constructor(contactAddress: string, cause: unknown) {
    super(`contact already absent: ${contactAddress}`, { cause });
    this.name = 'ContactAlreadyAbsentError';
    this.contactAddress = contactAddress;
  }
}

/** The removal named one exact address, so this code can only mean that contact is absent. */
function isExactSdkMissingContact(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'NO_SUCH_CONTACT';
}

export class RoomIdentityMismatchError extends Error {
  constructor(expected: string, found: string) {
    super(`room identity mismatch during rebind: expected "${expected}", found "${found}"`);
    this.name = 'RoomIdentityMismatchError';
  }
}

/** Standard-SDK room identities created by local name and then selected by permanent address. */
export class PacketRegistry {
  private readonly packets = new Map<string, SdkRoomPacket>();
  private readonly trackers = new Map<string, () => void>();
  private readonly host: OursRuntimeClientFactory;
  private readonly stateDir: string;
  private readonly fs: typeof fs;
  private readonly log: (...parts: unknown[]) => void;
  private readonly onNotify: (roomId: string, event: string) => void | Promise<void>;
  private readonly onResourceHealth: (roomId: string, healthy: boolean, pending?: boolean) => void;
  private readonly rebindSleep: (ms: number) => Promise<void>;
  private readonly rebindRandom: () => number;
  private readonly owners?: RoomOwnerLedger;
  private readonly trace?: OperationTrace;
  private readonly unsubscribe: () => void;

  constructor(host: OursRuntimeClientFactory, stateDir: string, options: PacketRegistryOptions = {}) {
    this.host = host;
    this.stateDir = stateDir;
    this.fs = options.fs ?? fs;
    this.log = options.log ?? (() => {});
    this.onNotify = options.onNotify ?? (() => {});
    this.onResourceHealth = options.onResourceHealth ?? (() => {});
    this.rebindSleep = options.rebindSleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.rebindRandom = options.rebindRandom ?? Math.random;
    this.owners = options.owners;
    this.trace = options.trace;
    this.unsubscribe = host.onIdentityNotify((agentId, event) => {
      const found = [...this.packets.entries()].find(([, packet]) => packet.agentId === agentId);
      if (!found) return;
      const [roomId, packet] = found;
      return packet.refresh().then(
        () => this.onNotify(roomId, event?.event === 'contact_removed' ? 'contact_removed' : 'message_received'),
        (error) => { this.log(`[${packet.name}] failed to refresh SDK state after notification:`, error); throw error; },
      );
    });
  }

  get size(): number { return this.packets.size; }
  get(roomId: string): RoomPacket | undefined { return this.packets.get(roomId); }

  async preflightCreate(roomId: string, identityName: string): Promise<void> {
    validateRoomId(roomId);
    await this.assertStandardIdentity(roomId, identityName);
    this.assertNoLegacyState(roomId);
    if (this.packets.has(roomId)) throw new Error(`room identity "${roomId}" is already hosted`);
    const localNames = new Set([identityName]);
    const available = await this.host.listIdentityNames(localNames);
    if (available.has(identityName)) {
      throw await sdkNameError(
        'NAME_TAKEN',
        `shared ours daemon already contains unproven room identity "${identityName}"; ` +
        'refusing to adopt it without a durably recorded address',
      );
    }
  }

  async create(roomId: string, identityName: string, bio = `ours-cowork mission room ${roomId}`): Promise<RoomPacket> {
    await this.preflightCreate(roomId, identityName);
    const owner = this.owners?.mint(roomId);
    const client = await this.host.createClient(owner);
    try {
      const created = await client.createIdentity({
        name: identityName,
        bio,
        type: 'application',
      });
      const packet = new SdkRoomPacket(created.info, client, {
        roomId, log: this.log, sleep: this.rebindSleep, random: this.rebindRandom,
        onReleased: () => this.forgetOwner(roomId, owner), trace: this.trace,
      });
      await packet.refresh();
      this.packets.set(roomId, packet);
      this.track(roomId, packet.agentId);
      return packet;
    } catch (error) {
      await this.discard(roomId, client, owner);
      if (await isTypedNameRefusal(error)) {
        throw error;
      }
      throw new Error(`failed to provision standard SDK identity for room "${roomId}"`, { cause: error });
    }
  }

  async restore(roomId: string, expectedAddress: string, identityName: string): Promise<RoomPacket> {
    validateRoomId(roomId);
    await this.assertStandardIdentity(roomId, identityName);
    this.assertNoLegacyState(roomId);
    const expected = parseIdentityAddress(expectedAddress);
    if (!expected) {
      throw new Error(`refusing to restore room identity "${identityName}" without a durably recorded address`);
    }
    if (this.packets.has(roomId)) throw new Error(`room identity "${roomId}" is already hosted`);
    // Reconnect as this room's recorded owner: after an abrupt loss of the
    // whole cowork process tree the daemon still holds that exact lease.
    const recorded = this.owners?.recorded(roomId);
    if (recorded !== undefined) {
      try {
        return await this.restoreAs(roomId, expected, identityName, recorded, true);
      } catch (error) {
        // For an external owner the daemon raises BINDING_REASSIGNED only once
        // that exact ID is in its retired set ("use a new owner instance
        // token"). Every other refusal keeps the record and fails the restore.
        if (sdkErrorCode(error) !== 'BINDING_REASSIGNED') throw error;
        this.owners!.forget(roomId, recorded);
      }
    }
    return this.restoreAs(roomId, expected, identityName, this.owners?.mint(roomId), false);
  }

  private async restoreAs(
    roomId: string,
    expected: AgentAddress,
    identityName: string,
    owner: string | undefined,
    reconnect: boolean,
  ): Promise<RoomPacket> {
    const client = await this.host.createClient(owner);
    try {
      const bound = await traced(this.trace, 'sdk', 'choose_identity',
        () => client.chooseIdentity({ id: expected.agentId, force: false }));
      if (bound.principalCid !== expected.principalCid) {
        throw new Error(`restored room identity CID mismatch: expected "${expected.principalCid}", found "${bound.principalCid}"`);
      }
      const packet = new SdkRoomPacket(bound, client, {
        roomId, log: this.log, sleep: this.rebindSleep, random: this.rebindRandom,
        onReleased: () => this.forgetOwner(roomId, owner), trace: this.trace,
      });
      await packet.refresh();
      if (reconnect) this.log(JSON.stringify({ event: 'room_owner_reconnected', room_id: roomId, identity_cid: bound.principalCid }));
      this.packets.set(roomId, packet);
      this.track(roomId, packet.agentId);
      return packet;
    } catch (error) {
      // A refused reconnect must not release the recorded owner's own lease.
      if (reconnect) await client.close().catch(() => {});
      else await this.discard(roomId, client, owner);
      if (sdkErrorCode(error) === 'NO_SUCH_IDENTITY') {
        throw new Error(`shared ours daemon does not contain the established room identity "${identityName}"`, { cause: error });
      }
      throw error;
    }
  }

  private forgetOwner(roomId: string, owner: string | undefined): void {
    if (owner !== undefined) this.owners?.forget(roomId, owner);
  }

  /** Release a never-hosted fresh owner and its record. */
  private async discard(roomId: string, client: OursClient, owner: string | undefined): Promise<void> {
    const released = await client.releaseLease().then((result) => !(result.failed > 0), () => false);
    if (released) this.forgetOwner(roomId, owner);
  }

  async rebind(roomId: string): Promise<{ name: string; cid: string; status: 'rebound' }> {
    validateRoomId(roomId);
    const packet = this.packets.get(roomId);
    if (!packet) throw new Error(`room packet "${roomId}" is not hosted`);
    return packet.rebind();
  }

  /** Release one local SDK lease without deleting the persisted daemon identity. */
  async unhost(roomId: string): Promise<void> {
    validateRoomId(roomId);
    const packet = this.packets.get(roomId);
    if (!packet) return;
    this.untrack(roomId);
    this.packets.delete(roomId);
    await packet.close();
  }

  async destroy(roomId: string): Promise<string[]> {
    validateRoomId(roomId);
    const packet = this.packets.get(roomId);
    if (!packet) return [];
    try {
      await packet.destroy();
      this.packets.delete(roomId);
      return [];
    } catch (error) {
      throw new Error(`failed to remove standard SDK identity for room "${roomId}"`, { cause: error });
    } finally {
      // A failed destroy must not leave a watch polling an identity this
      // registry has stopped answering for.
      this.untrack(roomId);
    }
  }

  async quiesce(): Promise<void> {
    this.unsubscribe();
    for (const untrack of this.trackers.values()) untrack();
    this.trackers.clear();
    await Promise.all([...this.packets.values()].map((packet) => packet.quiesce()));
  }

  async unhostAll(): Promise<void> {
    this.unsubscribe();
    for (const roomId of [...this.trackers.keys()]) this.untrack(roomId);
    const errors: unknown[] = [];
    for (const [roomId, packet] of [...this.packets]) {
      try { await packet.close(); } catch (error) { errors.push(error); }
      this.packets.delete(roomId);
    }
    if (errors.length) throw new AggregateError(errors, 'failed to release room SDK leases');
  }

  /** Begin the shared daemon notification watch for one room agent. */
  private track(roomId: string, agentId: string): void {
    // Subscribe before the watcher reports startup health.
    const unsubscribe = this.host.onResourceHealth?.((id, healthy, pending) => {
      if (id === agentId) this.onResourceHealth(roomId, healthy, pending);
    });
    try {
      const untrack = this.host.trackIdentity(agentId);
      this.trackers.set(roomId, () => {
        try { untrack(); }
        finally { unsubscribe?.(); this.onResourceHealth(roomId, true); }
      });
    } catch (error) {
      unsubscribe?.(); this.onResourceHealth(roomId, true); throw error;
    }
  }

  private untrack(roomId: string): void {
    const dispose = this.trackers.get(roomId);
    if (!dispose) return;
    this.trackers.delete(roomId);
    try { dispose(); } catch (error) {
      this.log(`failed to stop the notification watch for room "${roomId}":`, error);
    }
  }

  private assertNoLegacyState(roomId: string): void {
    const live = join(this.stateDir, 'rooms', roomId, 'live');
    if (this.fs.existsSync(join(live, 'identity.key')) || this.fs.existsSync(join(live, 'state_data.bin'))) {
      throw new LegacyCoworkStateError(roomId);
    }
  }

  private async assertStandardIdentity(roomId: string, identityName: string): Promise<void> {
    const detail = sdkIdentityNameError(identityName);
    if (detail !== undefined) throw await sdkNameError('NAME_INVALID', `generated room identity name is invalid: ${detail}`);
    if (!isStandardRoomIdentityName(roomId, identityName)) throw new LegacyCoworkStateError(roomId);
  }
}

async function sdkNameError(code: 'NAME_INVALID' | 'NAME_TAKEN', message: string): Promise<Error> {
  const { OursError } = await import('@ours.network/sdk');
  return new OursError(code, message);
}

async function isTypedNameRefusal(error: unknown): Promise<boolean> {
  const { OursError } = await import('@ours.network/sdk');
  if (!(error instanceof OursError)) return false;
  const code = error.code;
  return code === 'NAME_INVALID' || code === 'NAME_TAKEN';
}

export class SdkRoomPacket implements RoomPacket {
  readonly name: string;
  readonly cid: string;
  readonly agentId: string;
  readonly address: string;
  private readonly client: OursClient;
  private readonly roomId: string;
  private readonly log: (...parts: unknown[]) => void;
  private readonly rebindSleep: (ms: number) => Promise<void>;
  private readonly rebindRandom: () => number;
  private readonly onReleased: () => void;
  private readonly trace?: OperationTrace;
  private rebindWork?: Promise<{ name: string; cid: string; status: 'rebound' }>;
  private contacts: RoomContact[] = [];
  private hasInviteProvenance = false;
  private invites: Array<{ invite_id: string; mode: InviteMode }> = [];
  private refreshWork?: Promise<void>;
  private contactRefreshWork?: Promise<void>;

  constructor(
    identity: { id: string; name: string; principalCid: string },
    client: OursClient,
    recovery: {
      roomId?: string;
      log?: (...parts: unknown[]) => void;
      sleep?: (ms: number) => Promise<void>;
      random?: () => number;
      onReleased?: () => void;
      trace?: OperationTrace;
    } = {},
  ) {
    this.roomId = recovery.roomId ?? identity.name;
    this.name = identity.name;
    this.cid = identity.principalCid;
    this.agentId = identity.id;
    this.address = identityAddress(identity.id, identity.principalCid);
    this.client = client;
    this.log = recovery.log ?? (() => {});
    this.rebindSleep = recovery.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.rebindRandom = recovery.random ?? Math.random;
    this.onReleased = recovery.onReleased ?? (() => {});
    this.trace = recovery.trace;
  }

  rebind(): Promise<{ name: string; cid: string; status: 'rebound' }> {
    this.rebindWork ??= this.rebindUnlocked().finally(() => { this.rebindWork = undefined; });
    return this.rebindWork;
  }

  private async rebindUnlocked(): Promise<{ name: string; cid: string; status: 'rebound' }> {
    this.observe('identity_rebind_detected');
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      this.observe('identity_rebind_attempt', { attempt });
      try {
        const bound = await this.sdkCall('choose_identity', () => this.client.chooseIdentity({ id: this.agentId, force: false }));
        if (bound.principalCid !== this.cid) {
          throw new RoomIdentityMismatchError(this.cid, bound.principalCid);
        }
        // Direct calls are intentional: calling refresh()/runBound() while the
        // single-flight promise is active would recursively wait on itself.
        await this.refreshUnlocked();
        this.observe('identity_rebind_succeeded', { attempt });
        return { name: this.name, cid: this.cid, status: 'rebound' };
      } catch (error) {
        lastError = error;
        const code = sdkErrorCode(error);
        if (error instanceof RoomIdentityMismatchError || !isTransientTransportError(error) || attempt === 3) {
          this.observe('identity_rebind_failed', {
            attempt,
            code: code ?? (error instanceof RoomIdentityMismatchError ? 'CID_MISMATCH' : 'RECOVERY_FAILED'),
          });
          throw error;
        }
        const delay_ms = Math.round(100 * (2 ** (attempt - 1)) * (0.75 + this.rebindRandom() * 0.5));
        this.observe('identity_rebind_retry', { attempt, delay_ms });
        await this.rebindSleep(delay_ms);
      }
    }
    throw lastError;
  }

  private async runBound<T>(operation: () => Promise<T>, label?: SdkOperation): Promise<T> {
    try {
      return await (label === undefined ? operation() : this.sdkCall(label, operation, 1));
    } catch (error) {
      const code = sdkErrorCode(error);
      if (code !== 'NOT_BOUND' && code !== 'BINDING_REASSIGNED') throw error;
      await this.rebind();
      return label === undefined ? operation() : this.sdkCall(label, operation, 2);
    }
  }

  /** One concrete SDK call as a diagnostic span; exactly `operation()` without a trace. */
  private sdkCall<T>(label: SdkOperation, operation: () => Promise<T>, attempt = 1): Promise<T> {
    return traced(this.trace, 'sdk', label, operation, attempt);
  }

  private observe(event: string, detail: Record<string, unknown> = {}): void {
    this.log(JSON.stringify({ event, room_id: this.roomId, identity_name: this.name, identity_agent_id: this.agentId, identity_cid: this.cid, ...detail }));
  }

  refresh(): Promise<void> {
    this.refreshWork ??= this.runBound(() => this.refreshUnlocked()).finally(() => { this.refreshWork = undefined; });
    return this.refreshWork;
  }

  private async refreshUnlocked(): Promise<void> {
    await this.refreshContactsUnlocked();
    this.invites = (await this.sdkCall('list_invites', () => this.client.listInvites())).flatMap((invite) =>
      invite.mode === 'one_time' || invite.mode === 'public'
        ? [{ invite_id: invite.invite_id, mode: invite.mode }]
        : []);
  }

  refreshContacts(): Promise<void> {
    this.contactRefreshWork ??= this.runBound(() => this.refreshContactsUnlocked())
      .finally(() => { this.contactRefreshWork = undefined; });
    return this.contactRefreshWork;
  }

  private async refreshContactsUnlocked(): Promise<void> {
    type ContactsWithOrigins = Awaited<ReturnType<OursClient['listContacts']>> & {
      origins?: Record<string, string>;
    };
    const listed = await this.sdkCall('list_contacts', () => this.client.listContacts()) as ContactsWithOrigins;
    this.hasInviteProvenance = listed.origins !== undefined;
    this.contacts = listed.contacts.map((contact) => ({
      ...contact,
      ...(listed.origins?.[contact.address] === undefined
        ? {}
        : { accepted_via_invite_id: listed.origins[contact.address] }),
    }));
  }

  async mintInvite(mode: InviteMode): Promise<{ blob: string; invite_id: string; reusable: boolean }> {
    const result = await this.runBound(() => this.client.generateInvite({ mode }), 'generate_invite');
    await this.refresh();
    return { blob: result.blob, invite_id: result.inviteId, reusable: mode === 'public' };
  }

  async addContact(invite: string): Promise<{ invite_id: string; address: string; inviter_name: string; pending_name: string }> {
    const decoded = unpackInvite(invite, MAX_EXTERNAL_INVITE_BYTES);
    const result = await this.runBound(() => this.client.addContact({ invite }), 'add_contact');
    await this.refresh();
    return {
      invite_id: createHash('sha256').update(decoded).digest('hex'),
      address: result.address,
      inviter_name: result.agentName,
      pending_name: result.contactName,
    };
  }

  async revokeInvite(inviteId: string): Promise<{ revoked: boolean }> {
    const result = await this.runBound(() => this.client.revokeInvite({ invite_id: inviteId }), 'revoke_invite');
    await this.refresh();
    return { revoked: result.revoked };
  }

  listInvites(): Array<{ invite_id: string; mode: InviteMode }> { return this.invites.map((invite) => ({ ...invite })); }
  get supportsInviteProvenance(): boolean { return this.hasInviteProvenance; }
  listContacts(): RoomContact[] {
    return this.contacts.map((contact) => ({ ...contact }));
  }

  async listLocalPeers(): Promise<Array<{ name: string; principal_name?: string; address: string }>> {
    const rows = await this.runBound(() => this.client.listIdentities());
    return rows.filter((row) => row.principalCid === this.cid && row.id !== this.agentId
      && row.temp?.state !== 'stale' && row.temp?.state !== 'closing')
      .map((row) => ({ name: row.name, principal_name: row.principalName, address: row.address }));
  }

  private runtimeHandlers?: RoomRuntimeCommandHandlers;

  async registerRuntimeCommands(handlers: RoomRuntimeCommandHandlers): Promise<void> {
    this.runtimeHandlers = handlers;
    await this.runBound(() => this.client.registerCommands([
      ...(handlers.consumerCommands ?? []),
      ...(handlers.startThread === undefined ? [] : [{
        name: 'start_thread',
        description: 'Create a scoped reply thread for an explicit set of room participant IDs.',
        input_schema: {
          type: 'object',
          additionalProperties: false,
          required: ['topic', 'participant_ids', 'idempotency_key'],
          properties: {
            topic: {
              type: 'string',
              minLength: 1,
              maxLength: 120,
              pattern: '^(?![\\s\\S]*[\\p{Cc}\\p{Cf}])[\\s\\S]*\\S[\\s\\S]*$',
            },
            participant_ids: {
              type: 'array',
              minItems: 1,
              uniqueItems: true,
              items: { type: 'string', pattern: '^[0-7][0-9a-hjkmnp-tv-z]{25}$' },
            },
            idempotency_key: {
              type: 'string',
              pattern: '^[A-Za-z0-9._:-]{1,128}$',
            },
          },
        },
        handler: handlers.startThread,
      }]),
      {
        name: 'list-members',
        description: 'List the room roster using contact-safe member fields.',
        input_schema: { type: 'object', additionalProperties: false },
        handler: handlers.listMembers,
      },
      {
        name: 'remove-member',
        description: 'Remove one room member by stable participant ID with revision and consent gates.',
        input_schema: {
          type: 'object',
          additionalProperties: false,
          required: ['participant_id', 'expected_membership_epoch', 'confirm'],
          properties: {
            participant_id: { type: 'string', pattern: '^[0-7][0-9a-hjkmnp-tv-z]{25}$' },
            expected_membership_epoch: { type: 'integer', minimum: 0 },
            confirm: { const: true },
          },
        },
        handler: handlers.removeMember,
      },
      ...(handlers.sharedCommand === undefined ? [] : SHARED_ROOM_COMMANDS.map((name) => {
        const doc = [...ROOM_RPC_METHODS, ...PRIVATE_ROOM_RPC_METHODS].find((method) => method.method === name)!;
        const { room_id: _roomId, ...properties } = doc.params.properties as Record<string, JsonValue>;
        if (name === 'room.history') properties.view = { const: 'participant' };
        return {
          name,
          description: `${name === 'room.history' ? 'Read your visible messages using viewer-local after cursors.' : doc.description} Requires an explicit grant; applies only to this room.`,
          input_schema: {
            ...doc.params,
            properties,
            required: (doc.params.required as string[]).filter((field) => field !== 'room_id'),
          } as Record<string, JsonValue>,
          handler: (input: JsonValue, context: Readonly<CommandContext>) => handlers.sharedCommand!(name, input, context),
        };
      })),
    ]), 'register_commands');
  }

  async drainRuntimeCommands(onUnexpected: (item: InboxItem) => Promise<void>): Promise<void> {
    for (;;) {
      if (await this.runtimeHandlers?.shouldPause?.()) return;
      const [oldest] = (await this.runBound(() => this.client.listIncomingMessages(), 'list_incoming_messages'))
        .filter((message) => message.status === 'unread')
        .sort((left, right) => left.seq - right.seq);
      if (oldest === undefined || oldest.message_kind === undefined || oldest.message_kind === 'text') return;
      const pulled = await this.runBound(() => this.client.getMessages({ limit: 1 }), 'get_messages');
      if (pulled.messages.length > 1) throw new Error('SDK returned more than one message for limit 1');
      for (const history of pulled.messages) await onUnexpected(messageItem(history, 'read'));
      if (pulled.messages.length === 0
        && pulled.commands_handled === 0
        && pulled.command_results.length === 0) {
        throw new Error(`SDK did not consume leading typed message ${oldest.wire_id}`);
      }
    }
  }

  async listUnreadMessages(limit: number): Promise<InboxItem[]> {
    validateBatchLimit(limit);
    const unread = (await this.runBound(() => this.client.listIncomingMessages(), 'list_incoming_messages'))
      .filter((message) => message.status === 'unread')
      .sort((left, right) => left.seq - right.seq);
    const barrier = unread.findIndex((message) =>
      message.message_kind !== undefined && message.message_kind !== 'text');
    const metadata = (barrier < 0 ? unread : unread.slice(0, barrier))
      .filter((message) => message.message_kind === undefined || message.message_kind === 'text')
      .slice(0, limit);
    return Promise.all(metadata.map(async (listed) => {
      const history = await this.runBound(() => this.client.getHistoryItem({ wire_id: listed.wire_id }), 'get_history_item');
      if (history === null) throw new Error(`SDK history is missing unread message ${listed.wire_id}`);
      assertListedMessage(listed, history);
      return messageItem(history);
    }));
  }

  async acknowledgeMessage(
    expected: InboxItem,
    onUnexpected: (item: InboxItem) => Promise<void>,
  ): Promise<void> {
    for (;;) {
      if (await this.runtimeHandlers?.shouldPause?.()) return;
      const pulled = await this.runBound(() => this.client.getMessages({ limit: 1 }), 'get_messages');
      if (pulled.messages.length > 1) throw new Error('SDK returned more than one message for limit 1');
      const [history] = pulled.messages;
      if (history === undefined) return;
      const item = messageItem(history, 'read');
      if (sameMessageSource(item, expected)) {
        assertSameMessage(item, expected);
        return;
      }
      await onUnexpected(item);
    }
  }

  async listUnreadFiles(limit: number): Promise<FileInboxItem[]> {
    validateBatchLimit(limit);
    const unread = (await this.runBound(() => this.client.listIncomingFiles(), 'list_incoming_files'))
      .filter((file) => file.status === 'unread')
      .sort((left, right) => left.seq - right.seq)
      .slice(0, limit);
    return Promise.all(unread.map(async (file) => fileItem(file, await this.runBound(() => this.client.fetchFile(file.wire_id), 'fetch_file'))));
  }

  async acknowledgeFile(expected: FileInboxItem): Promise<void> {
    const pulled = await this.runBound(() => this.client.getFiles({ wire_ids: [expected.wire_id] }), 'get_files');
    if (pulled.files.length !== 1) {
      throw new Error(`SDK did not acknowledge selected file ${expected.wire_id}`);
    }
    assertReceivedFile(expected, pulled.files[0]!);
  }

  async send(contactAddress: string, body: string, replyTo?: ReplyReference): Promise<{ status: RelayStatus; wire_id?: string }> {
    return sendResult(this.runBound(() => this.client.sendMessage({
      address: contactAddress,
      text: body,
      ...(replyTo === undefined ? {} : {
        reply_to_wire_id: replyTo.wire_id,
        ...(replyTo.sentence === undefined ? {} : { reply_to_sentence: replyTo.sentence }),
      }),
    }), 'send_message'));
  }

  async sendFile(contactAddress: string, filename: string, mime: string, data: Buffer, replyTo?: ReplyReference): Promise<{ status: RelayStatus; wire_id?: string }> {
    const validName = FileNameSchema.parse(filename);
    const validMime = FileMimeSchema.parse(mime);
    if (data.length > MAX_FILE_BYTES) throw new RangeError(`room files must be at most ${MAX_FILE_BYTES} bytes (2 MiB)`);
    return sendResult(this.runBound(() => this.client.sendFile({
      address: contactAddress,
      data_base64: data.toString('base64'),
      filename: validName,
      mime: validMime,
      ...(replyTo === undefined ? {} : {
        reply_to_wire_id: replyTo.wire_id,
        ...(replyTo.sentence === undefined ? {} : { reply_to_sentence: replyTo.sentence }),
      }),
    }), 'send_file'));
  }

  async removeContact(contactAddress: string): Promise<{ status: RelayStatus; notified: boolean; key_material_retained: true }> {
    let result: Awaited<ReturnType<OursClient['removeContact']>>;
    try {
      result = await this.runBound(() => this.client.removeContact({ address: contactAddress }), 'remove_contact');
    } catch (error) {
      if (!isExactSdkMissingContact(error)) throw error;
      throw new ContactAlreadyAbsentError(contactAddress, error);
    }
    const notified = result.notified === true;
    // The mutation response is authoritative for this exact target, but it is
    // not a replacement contact list. Evict only that target synchronously so
    // a later, unrelated refresh failure cannot resurrect it in this process.
    // The next close attempt refreshes the complete view before taking effects.
    this.contacts = this.contacts.filter((contact) => contact.address !== contactAddress);
    return { status: notified ? 'queued' : 'send_failed', notified, key_material_retained: true };
  }

  async quiesce(): Promise<void> {
    // Notification refresh is started outside the service intake queue. Wait for
    // its existing work before retiring the owner, including a failed refresh.
    await Promise.allSettled([this.refreshWork, this.contactRefreshWork, this.rebindWork]);
  }

  async close(): Promise<void> {
    await this.quiesce();
    try {
      const result = await this.client.releaseLease();
      if (result.failed > 0) throw new Error('room lease cleanup incomplete');
      this.onReleased();
    } finally { await this.client.close(); }
  }

  async destroy(): Promise<void> {
    await this.quiesce();
    await this.client.removeIdentity({ id: this.agentId });
    await this.close();
  }
}

function sdkErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function isTransientTransportError(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false;
  return new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'])
    .has(String(error.code));
}

async function sendResult(work: Promise<SendOutcome | FileSendOutcome>): Promise<{ status: RelayStatus; wire_id?: string }> {
  try {
    const result = await work;
    if (result.kind === 'refused') return { status: 'send_failed' };
    return { status: 'queued', wire_id: result.wireId };
  } catch (error) {
    // The SDK confirmed delivery could not start for this address.
    const code = sdkErrorCode(error);
    if (code === 'NOT_A_CONTACT' || code === 'NO_SUCH_CONTACT') return { status: 'send_failed' };
    throw error;
  }
}

async function fileItem(file: IncomingFileMeta, bytes: Uint8Array): Promise<FileInboxItem> {
  assertIncomingFile(file, bytes);
  return {
    file_id: file.file_id,
    sender_id: identityAddress(file.peer_agent_id, file.from.id),
    sender_name: file.from.name,
    filename: file.filename,
    mime: file.mime,
    data: Buffer.from(bytes),
    date: normalizeDate(file.date),
    wire_id: file.wire_id,
    reply_to: cloneReply(file.reply_to),
  };
}

function messageItem(history: HistoryMessage, expectedState: 'unread' | 'read' = 'unread'): InboxItem {
  if (history.direction !== 'in'
    || history.inbox_state !== expectedState
    || history.status !== expectedState
    || history.text !== history.body) {
    throw new Error(`SDK returned an invalid ${expectedState} message history row ${history.wire_id}`);
  }
  validateSequence(history.seq, 'message');
  validateNumericId(history.msg_id, 'message');
  validateHistoryWireId(history.wire_id, 'message');
  validateReply(history.reply_to, 'message');
  return {
    msg_id: history.msg_id,
    sender_id: identityAddress(history.peer_agent_id, history.from.id),
    sender_name: history.from.name,
    text: history.text,
    date: normalizeDate(history.date),
    wire_id: history.wire_id,
    reply_to: cloneReply(history.reply_to),
  };
}

function assertListedMessage(
  listed: Awaited<ReturnType<OursClient['listIncomingMessages']>>[number],
  history: HistoryMessage,
): void {
  if (listed.seq !== history.seq
    || listed.msg_id !== history.msg_id
    || listed.wire_id !== history.wire_id
    || listed.peer_agent_id !== history.peer_agent_id
    || listed.from.id !== history.from.id
    || listed.from.name !== history.from.name
    || normalizeDate(listed.date) !== normalizeDate(history.date)
    || listed.encryption !== history.encryption
    || !sameReply(listed.reply_to, history.reply_to)) {
    throw new Error(`SDK unread metadata does not match message history ${listed.wire_id}`);
  }
}

function assertIncomingFile(file: IncomingFileMeta, bytes: Uint8Array): void {
  if (file.direction !== 'in' || file.inbox_state !== 'unread' || file.status !== 'unread') {
    throw new Error(`SDK returned an invalid unread file history row ${file.wire_id}`);
  }
  validateSequence(file.seq, 'file');
  validateNumericId(file.file_id, 'file');
  validateSelectableFileWireId(file.wire_id);
  validateReply(file.reply_to, 'file');
  if (file.byte_length !== bytes.byteLength
    || file.size !== bytes.byteLength
    || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error(`SDK blob does not match unread file metadata ${file.wire_id}`);
  }
}

function assertReceivedFile(expected: FileInboxItem, received: ReceivedFile): void {
  if (received.status !== 'processed'
    || received.file_id !== expected.file_id
    || received.wire_id !== expected.wire_id
    || received.from.address !== expected.sender_id
    || received.from.name !== expected.sender_name
    || received.filename !== expected.filename
    || received.mime !== expected.mime
    || received.size !== expected.data.byteLength
    || received.sha256 !== createHash('sha256').update(expected.data).digest('hex')
    || normalizeDate(received.date) !== expected.date) {
    throw new Error(`SDK selected file response does not match ${expected.wire_id}`);
  }
}

function sameMessageSource(left: InboxItem, right: InboxItem): boolean {
  return left.msg_id === right.msg_id && left.wire_id === right.wire_id;
}

function assertSameMessage(observed: InboxItem, expected: InboxItem): void {
  if (observed.sender_id !== expected.sender_id
    || observed.sender_name !== expected.sender_name
    || observed.text !== expected.text
    || observed.date !== expected.date
    || !sameReply(observed.reply_to, expected.reply_to)) {
    throw new Error(`SDK acknowledged message does not match ${expected.wire_id}`);
  }
}

function sameReply(left: ReplyReference | null, right: ReplyReference | null): boolean {
  if (left === null || right === null) return left === right;
  return left.wire_id === right.wire_id && left.sentence === right.sentence;
}

function validateBatchLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
    throw new RangeError('SDK intake batch limit must be an integer from 1 through 32');
  }
}

function validateSequence(value: number, kind: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`SDK returned an invalid ${kind} history sequence`);
}

function validateNumericId(value: number, kind: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`SDK returned an invalid ${kind} inbox id`);
}

function validateHistoryWireId(value: string, kind: string): void {
  if (value.length < 1 || value.length > 256) throw new Error(`SDK returned an invalid ${kind} wire id`);
}

function validateSelectableFileWireId(value: string): void {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error('SDK returned an invalid selectable file wire id');
}

function validateReply(value: ReplyReference | null, kind: string): void {
  if (value === null) return;
  validateHistoryWireId(value.wire_id, `${kind} reply`);
  if (value.sentence !== undefined && (!Number.isSafeInteger(value.sentence) || value.sentence < 1)) {
    throw new Error(`SDK returned an invalid ${kind} reply sentence`);
  }
}

function cloneReply(reply: ReplyReference | null): ReplyReference | null {
  return reply === null ? null : {
    wire_id: reply.wire_id,
    ...(reply.sentence === undefined ? {} : { sentence: reply.sentence }),
  };
}

function normalizeDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error(`SDK returned an invalid message timestamp: ${value}`);
  return date.toISOString();
}

function validateRoomId(roomId: string): void {
  if (!/^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(roomId)) throw new Error(`invalid room id "${roomId}"`);
}

export function unpackInvite(encoded: string, maximumBytes?: number): Buffer {
  const normalized = encoded.replace(/\s+/g, '');
  if ((maximumBytes !== undefined && Buffer.byteLength(encoded, 'utf8') > maximumBytes)
    || normalized.length === 0 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new Error('the invite blob is empty, oversized, or invalid base64url');
  }
  const compressed = Buffer.from(normalized, 'base64url');
  if (compressed.length === 0) throw new Error('the invite blob is empty or invalid base64url');
  return Buffer.from(maximumBytes === undefined
    ? brotliDecompressSync(compressed)
    : brotliDecompressSync(compressed, { maxOutputLength: maximumBytes }));
}

export function packInvite(raw: Buffer): string {
  return brotliCompressSync(raw, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  }).toString('base64url');
}
