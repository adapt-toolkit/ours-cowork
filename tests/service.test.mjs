import { ROOM_AGENT_ID, agentId, fixtureAddress } from './fixtures/principal.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';

import { OursError } from '@ours.network/sdk';
import { RoomService, RoomServiceError } from '../src/service.ts';
import {
  CoworkIdentityNameError,
  isStandardRoomIdentityName,
  MAX_HISTORY_PAGE_BYTES,
  sdkIdentityNameError,
} from '../src/contracts.ts';
import { ContactAlreadyAbsentError, LegacyCoworkStateError, packInvite } from '../src/packets.ts';
import { ThreadFailure } from '../src/thread-contracts.ts';

const ROOM_ID = '01jz6y7n8p9q0r1s2t3v4w5x6y';
const CALLER_PRINCIPAL_CID = 'A'.repeat(64);
const ALICE_CID = fixtureAddress('alice', CALLER_PRINCIPAL_CID);
const BOB_CID = fixtureAddress('bob', CALLER_PRINCIPAL_CID);
const OUTSIDER_CID = fixtureAddress('outsider', CALLER_PRINCIPAL_CID);
const MESSAGE_IDS = [
  '01jz6y7n8p9q0r1s2t3v4w5x6z',
  '01jz6y7n8p9q0r1s2t3v4w5x70',
  '01jz6y7n8p9q0r1s2t3v4w5x71',
];
const TIMES = [
  '2026-08-02T10:11:12.000Z',
  '2026-08-02T10:11:13.000Z',
  '2026-08-02T10:11:14.000Z',
  '2026-08-02T10:11:15.000Z',
  '2026-08-02T10:11:16.000Z',
  '2026-08-02T10:11:17.000Z',
  '2026-08-02T10:11:18.000Z',
  '2026-08-02T10:11:19.000Z',
  '2026-08-02T10:11:20.000Z',
  '2026-08-02T10:11:21.000Z',
  '2026-08-02T10:11:22.000Z',
  '2026-08-02T10:11:23.000Z',
  '2026-08-02T10:11:24.000Z',
];

class MemoryStore {
  rooms = new Map();
  records = new Map();
  tails = new Map();
  ownership = new AsyncLocalStorage();
  beforeSave;
  afterSave;
  beforeAppend;

  mutex(roomId, work) {
    if (!work) return { runExclusive: (nested) => this.mutex(roomId, nested) };
    if (this.ownership.getStore() === roomId) return Promise.resolve().then(work);
    const previous = this.tails.get(roomId) ?? Promise.resolve();
    const result = previous.then(() => this.ownership.run(roomId, work));
    this.tails.set(roomId, result.then(() => undefined, () => undefined));
    return result;
  }

  async create(room) {
    assert(!this.rooms.has(room.room_id));
    this.rooms.set(room.room_id, structuredClone(room));
    this.records.set(room.room_id, []);
    return structuredClone(room);
  }

  async load(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`missing room ${roomId}`);
    return structuredClone(room);
  }

  async save(room) {
    if (this.beforeSave) await this.beforeSave(room);
    this.rooms.set(room.room_id, structuredClone(room));
    if (this.afterSave) await this.afterSave(room);
    return structuredClone(room);
  }

  async list() { return [...this.rooms.values()].map((room) => structuredClone(room)); }

  async discardPendingProvisioning(roomId, expectedIdentityName) {
    const room = this.rooms.get(roomId);
    const records = this.records.get(roomId);
    if (!room
      || room.state !== 'provisioning'
      || room.status !== 'packet_pending'
      || room.identity_cid !== ''
      || room.identity_name !== expectedIdentityName
      || room.invites.length !== 0
      || room.seats.length !== 0
      || records?.length !== 0) {
      throw new Error(`room ${roomId} is not the exact empty provisioning sentinel`);
    }
    this.rooms.delete(roomId);
    this.records.delete(roomId);
  }

  async append(roomId, draft) {
    if (this.beforeAppend) await this.beforeAppend(draft);
    const list = this.records.get(roomId);
    const record = { ...structuredClone(draft), seq: list.length + 1, record_id: `${roomId}:${list.length + 1}` };
    list.push(record);
    return structuredClone(record);
  }

  async read(roomId, options = {}) {
    const after = options.after ?? 0;
    const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
    return this.records.get(roomId).filter((record) => record.seq > after).slice(0, limit).map((record) => structuredClone(record));
  }
}

class FakePacket {
  supportsInviteProvenance = false;
  name;
  cid;
  mintCalls = [];
  revokeCalls = [];
  revokeFailures = new Map();
  invites = [];
  contacts = [];
  localPeers = [];
  async listLocalPeers() { return this.localPeers; }
  nextInvite = 1;
  addCalls = [];
  addResult = {
    invite_id: 'external-invite-1',
    address: fixtureAddress('external', 'AB'.repeat(32)),
    inviter_name: 'External inviter',
    pending_name: '',
  };
  runtimeCommands;

  constructor(name, cid) { this.name = name; this.cid = cid; this.agentId = ROOM_AGENT_ID; this.address = `${ROOM_AGENT_ID}@${cid}`; }

  async mintInvite(mode) {
    this.mintCalls.push(mode);
    const invite_id = `core-invite-${this.nextInvite++}`;
    this.invites.push({ invite_id, mode });
    return { blob: `SECRET-BLOB-${invite_id}`, invite_id, reusable: mode === 'public' };
  }

  async addContact(invite) {
    this.addCalls.push(invite);
    return structuredClone(this.addResult);
  }

  async revokeInvite(inviteId) {
    this.revokeCalls.push(inviteId);
    const failure = this.revokeFailures.get(inviteId);
    if (failure) {
      this.revokeFailures.delete(inviteId);
      throw failure;
    }
    this.invites = this.invites.filter((invite) => invite.invite_id !== inviteId);
    return { revoked: true };
  }

  listInvites() { return structuredClone(this.invites); }
  async refreshContacts() {}
  listContacts() { return structuredClone(this.contacts); }
  async registerRuntimeCommands(handlers) { this.runtimeCommands = handlers; }
  async rebind() { return { name: this.name, cid: this.cid, status: 'rebound' }; }
  listUnreadMessages() { return Promise.resolve([]); }
  listUnreadFiles() { return Promise.resolve([]); }
  acknowledgeFile() { return Promise.resolve(); }
  sendFile() { throw new Error('not used'); }
  async acknowledgeMessage() {}
  async send() { return { status: 'queued', wire_id: 'wire' }; }
  async removeContact(contact) {
    this.removeContactCalls = [...(this.removeContactCalls ?? []), contact];
    this.contacts = this.contacts.filter((candidate) => candidate.address !== contact);
    return { status: 'queued', notified: true, key_material_retained: true };
  }
  async sign() { return 'signature'; }
  async rebind() { this.rebindCalls = (this.rebindCalls ?? 0) + 1; return { name: this.name, cid: this.cid, status: 'rebound' }; }
}

class FakeRegistry {
  packets = new Map();
  identityNames = new Set();
  preflightCalls = [];
  createCalls = [];
  restoreCalls = [];
  failCreate;
  restoreResult;
  restoreFailure = new Error('live SDK identity state is missing');

  get(roomId) { return this.packets.get(roomId); }

  async preflightCreate(roomId, identityName) {
    this.preflightCalls.push({ roomId, identityName });
    const invalid = sdkIdentityNameError(identityName);
    if (invalid !== undefined) throw new OursError('NAME_INVALID', invalid);
    if (!isStandardRoomIdentityName(roomId, identityName)) throw new LegacyCoworkStateError(roomId);
    if (this.identityNames.has(identityName)) {
      throw new OursError(
        'NAME_TAKEN',
        `shared daemon already contains unproven room identity "${identityName}"; refusing to adopt it`,
      );
    }
  }

  async create(roomId, identityName, bio) {
    this.createCalls.push({ roomId, identityName, bio });
    await this.preflightCreate(roomId, identityName);
    if (this.failCreate) {
      const failure = this.failCreate;
      this.failCreate = undefined;
      throw failure;
    }
    assert.equal(this.packets.has(roomId), false, 'must never provision a duplicate packet');
    const packet = new FakePacket(identityName, '1'.repeat(64));
    this.packets.set(roomId, packet);
    this.identityNames.add(identityName);
    return packet;
  }

  async restore(roomId, expectedAddress, identityName, bio) {
    this.restoreCalls.push({ roomId, expectedAddress, identityName, bio });
    const invalid = sdkIdentityNameError(identityName);
    if (invalid !== undefined) throw new OursError('NAME_INVALID', invalid);
    if (!isStandardRoomIdentityName(roomId, identityName)) throw new LegacyCoworkStateError(roomId);
    if (this.restoreResult) {
      this.packets.set(roomId, this.restoreResult);
      return this.restoreResult;
    }
    throw this.restoreFailure;
  }

  async rebind(roomId) {
    const packet = this.packets.get(roomId);
    if (!packet) throw new Error('not hosted');
    return packet.rebind();
  }
}

function fixture(options = {}) {
  const store = new MemoryStore();
  const registry = new FakeRegistry();
  let timeIndex = 0;
  let messageIndex = 0;
  const service = new RoomService(store, registry, {
    roomId: () => ROOM_ID,
    messageId: () => MESSAGE_IDS[messageIndex++],
    now: () => TIMES[timeIndex++],
    ...options,
  });
  return { store, registry, service };
}

async function create(f) {
  return f.service.createRoom({ goal: 'Ship the room', briefing: 'Read the mission.' });
}

test('create validates caller input first and provisions exactly one SDK room identity', async () => {
  const f = fixture();
  await assert.rejects(
    f.service.createRoom({ goal: 'Ship', briefing: 'Brief', identity_cid: 'forged', identity_agent_id: ROOM_AGENT_ID }),
    /unrecognized|invalid/i,
  );
  await assert.rejects(
    f.service.createRoom({ name: 'hidden\u200bname', goal: 'Ship', briefing: 'Brief' }),
    /control|format/i,
  );
  assert.equal(f.registry.createCalls.length, 0);

  const room = await create(f);
  assert.deepEqual(f.registry.createCalls, [{
    roomId: ROOM_ID,
    identityName: 'cowork:Room 01jz6y7n',
    bio: `ours-cowork mission room ${ROOM_ID}`,
  }]);
  assert.equal(room.identity_name, 'cowork:Room 01jz6y7n');
  assert.equal(room.room_name, 'Room 01jz6y7n');
  assert.equal(room.identity_cid, '1'.repeat(64));
  assert.equal(room.state, 'provisioning');
});

test('external acceptance persists a zero-authority pending seat and returns only redacted metadata', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  const secret = packInvite(Buffer.from('decoded external invite bytes'));
  const receipt = await f.service.acceptExternalInvite(ROOM_ID, {
    role: 'reviewer', invite: secret, expected_cid: fixtureAddress('external', 'ab'.repeat(32)),
  });
  assert.equal(receipt.state, 'pending');
  assert.equal(receipt.identity, fixtureAddress('external', 'AB'.repeat(32)));
  assert.equal(receipt.role, 'reviewer');
  assert.equal(JSON.stringify(receipt).includes(secret), false);
  const stored = await f.store.load(ROOM_ID);
  assert.equal(stored.state, 'provisioning');
  assert.equal(stored.membership_epoch, 0);
  assert.equal(stored.seats.length, 1);
  assert.equal(stored.seats[0].state, 'pending');
  assert.equal(stored.seats[0].accepted_at, undefined);
  assert.match(stored.seats[0].invite_sha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(stored).includes(secret), false);
  assert.equal(f.store.records.get(ROOM_ID).length, 0, 'pending seats receive no briefing or traffic intents');
  assert.deepEqual(packet.addCalls, [secret]);
});

test('external expected-CID mismatch writes no seat and the exact pending CID activates on SDK contact completion', async () => {
  const f = fixture();
  await create(f);
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Review exactly.' });
  const packet = f.registry.get(ROOM_ID);
  const secret = packInvite(Buffer.from('different decoded invite bytes'));
  await assert.rejects(
    f.service.acceptExternalInvite(ROOM_ID, {
      role: 'reviewer', invite: secret, expected_cid: fixtureAddress('external', 'CD'.repeat(32)),
    }),
    /address did not match/,
  );
  assert.equal((await f.store.load(ROOM_ID)).seats.length, 0);

  const pending = await f.service.acceptExternalInvite(ROOM_ID, { role: 'reviewer', invite: secret });
  const originalParticipant = pending.participant_id;
  packet.contacts = [{ name: 'External inviter', address: fixtureAddress('external', 'EF'.repeat(32)) }];
  let room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.seats[0].state, 'pending', 'same display name on another CID is not authority');
  assert.equal(room.membership_epoch, 0);

  packet.contacts.push({ name: 'Renamed after authentication', address: fixtureAddress('external', 'AB'.repeat(32)) });
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.seats.length, 1);
  assert.equal(room.seats[0].participant_id, originalParticipant);
  assert.equal(room.seats[0].state, 'active');
  assert.equal(room.seats[0].display_name, 'Renamed after authentication');
  assert.equal(room.seats[0].role, 'reviewer');
  assert.equal(room.membership_epoch, 1);
  assert.equal(room.state, 'active');
  const briefings = f.store.records.get(ROOM_ID).filter((record) => record.kind === 'message');
  assert.deepEqual(briefings.map((record) => record.category), ['briefing', 'role_briefing']);
  assert(briefings.every((record) => record.recipient_identities[0] === fixtureAddress('external', 'AB'.repeat(32))));
});

test('external acceptance refuses an already-known CID because a second SDK redemption is ambiguous', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Existing contact', address: fixtureAddress('external', 'AB'.repeat(32)) }];
  const secret = packInvite(Buffer.from('new but ambiguous redemption'));
  await assert.rejects(
    f.service.acceptExternalInvite(ROOM_ID, { role: 'reviewer', invite: secret }),
    /already a contact|ambiguous/i,
  );
  assert.equal((await f.store.load(ROOM_ID)).seats.length, 0);
  assert.deepEqual(packet.addCalls, [secret]);
});

test('pending external seats can be cancelled without authority or epoch gain', async () => {
  const f = fixture();
  await create(f);
  const pending = await f.service.acceptExternalInvite(ROOM_ID, {
    role: 'reviewer', invite: packInvite(Buffer.from('cancel me')),
  });
  const removal = await f.service.removeParticipant(ROOM_ID, { participant: pending.participant_id });
  assert.equal(removal.status, 'cancelled_pending');
  assert.equal(removal.epoch, 0);
  assert.equal(removal.notified, false);
  let room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.seats[0].state, 'removed');
  assert.equal(room.seats[0].accepted_at, undefined);
  assert.equal(room.membership_epoch, 0);
  assert.equal((await f.store.read(ROOM_ID)).length, 0);
});

test('a failed removal of a just-established pending contact leaves the seat retryable', async () => {
  const f = fixture();
  await create(f);
  const pending = await f.service.acceptExternalInvite(ROOM_ID, {
    role: 'reviewer', invite: packInvite(Buffer.from('complete during cancellation')),
  });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'External inviter', address: pending.identity }];
  packet.removeContact = async () => { throw new Error('daemon removal unavailable'); };

  await assert.rejects(
    f.service.removeParticipant(ROOM_ID, { participant: pending.participant_id }),
    /daemon removal unavailable/,
  );
  assert.equal((await f.service.showRoom(ROOM_ID)).seats[0].state, 'pending');
  assert.equal((await f.service.showRoom(ROOM_ID)).membership_epoch, 0);
});

test('late redemption after cancellation can be severed and safely re-accepted by the operator', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  const firstSecret = packInvite(Buffer.from('cancel before completion'));
  const cancelled = await f.service.acceptExternalInvite(ROOM_ID, { role: 'reviewer', invite: firstSecret });
  assert.equal((await f.service.removeParticipant(ROOM_ID, {
    participant: cancelled.participant_id,
  })).status, 'cancelled_pending');

  packet.contacts = [{ name: 'Late inviter', address: cancelled.identity }];
  let room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.seats[0].state, 'removed');
  packet.addResult = {
    ...packet.addResult, invite_id: 'external-invite-2', address: cancelled.identity,
  };
  const secondSecret = packInvite(Buffer.from('operator retries after late completion'));
  await assert.rejects(
    f.service.acceptExternalInvite(ROOM_ID, { role: 'reviewer', invite: secondSecret }),
    /already a contact|ambiguous/i,
  );

  const recovery = await f.service.removeParticipant(ROOM_ID, { participant: cancelled.participant_id });
  assert.equal(recovery.status, 'queued');
  assert.deepEqual(packet.removeContactCalls, [cancelled.identity]);
  assert.equal(packet.contacts.length, 0);

  const readmitted = await f.service.acceptExternalInvite(ROOM_ID, { role: 'reviewer', invite: secondSecret });
  packet.contacts = [{ name: 'Recovered inviter', address: readmitted.identity }];
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(room.seats.map((seat) => seat.state), ['removed', 'active']);
  assert.equal(room.seats[1].participant_id, readmitted.participant_id);
  assert.equal(room.membership_epoch, 1);
});

test('sequential long-title collisions are deterministic and leave no losing room sentinel', async () => {
  const store = new MemoryStore();
  const registry = new FakeRegistry();
  const ids = [ROOM_ID, '01jz6y7n8p9q0r1s2t3v4w5x70'];
  let timeIndex = 0;
  const service = new RoomService(store, registry, {
    roomId: () => ids.shift(),
    messageId: () => MESSAGE_IDS[0],
    now: () => TIMES[timeIndex++],
  });

  const shared = 'x'.repeat(57);
  const first = await service.createRoom({ name: `${shared}${'a'.repeat(7)}`, goal: 'One', briefing: 'Brief' });
  await assert.rejects(
    service.createRoom({ name: `${shared}${'b'.repeat(7)}`, goal: 'Two', briefing: 'Brief' }),
    (error) => error instanceof OursError && error.code === 'NAME_TAKEN',
  );
  assert.equal(first.identity_name, `cowork:${shared}`);
  assert.deepEqual((await service.listRooms()).map((room) => room.room_id), [first.room_id]);
  assert.equal(registry.packets.size, 1);
});

test('concurrent same-prefix room creation serializes the full provisioning boundary by identity name', async () => {
  const store = new MemoryStore();
  const registry = new FakeRegistry();
  const ids = [ROOM_ID, '01jz6y7n8p9q0r1s2t3v4w5x70'];
  let releaseFirst;
  const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
  let firstEnteredResolve;
  const firstEntered = new Promise((resolve) => { firstEnteredResolve = resolve; });
  const baseCreate = registry.create.bind(registry);
  registry.create = async (...args) => {
    if (registry.createCalls.length === 0) {
      firstEnteredResolve();
      await firstHeld;
    }
    return baseCreate(...args);
  };
  const service = new RoomService(store, registry, {
    roomId: () => ids.shift(), messageId: () => MESSAGE_IDS[0], now: () => TIMES[0],
  });
  const shared = '🤖'.repeat(57);
  const first = service.createRoom({ name: `${shared}${'a'.repeat(7)}`, goal: 'One', briefing: 'Brief' });
  await firstEntered;
  const second = service.createRoom({ name: `${shared}${'b'.repeat(7)}`, goal: 'Two', briefing: 'Brief' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.preflightCalls.length, 1, 'second preflight must wait behind the final-name lock');
  assert.equal(store.rooms.size, 1, 'only the first sentinel may exist while its provisioning is in flight');
  releaseFirst();
  const [one, two] = await Promise.allSettled([first, second]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  assert(two.reason instanceof OursError && two.reason.code === 'NAME_TAKEN');
  assert.equal(store.rooms.size, 1);
  assert.equal(registry.packets.size, 1);
  assert.equal(service.identityNameTails.size, 0, 'the last waiter must release the keyed lock entry');
});

test('a typed external NAME_TAKEN race discards only the fresh losing sentinel', async () => {
  const f = fixture();
  const collision = new OursError('NAME_TAKEN', 'external winner');
  f.registry.failCreate = collision;
  await assert.rejects(create(f), (error) => error === collision);
  assert.equal(f.store.rooms.size, 0);
  assert.equal(f.store.records.size, 0);
  assert.equal(f.registry.packets.size, 0);
});

test('a structural OursError lookalike never authorizes sentinel deletion', async () => {
  const f = fixture();
  const spoof = Object.assign(new Error('ambiguous partial failure'), {
    name: 'OursError', code: 'NAME_TAKEN',
  });
  f.registry.failCreate = spoof;
  await assert.rejects(create(f), (error) => error === spoof);
  assert.equal(f.store.rooms.size, 1);
  const retained = await f.store.load(ROOM_ID);
  assert.equal(retained.identity_cid, '');
  assert.equal(retained.status, 'packet_pending');
});

test('a genuine generated NAME_INVALID fails before any durable room or registry side effect', async () => {
  const f = fixture();
  await assert.rejects(
    f.service.createRoom({ name: `${'a'.repeat(51)}/tail`, goal: 'Ship', briefing: 'Brief' }),
    (error) => error instanceof CoworkIdentityNameError && error.code === 'NAME_INVALID',
  );
  assert.equal(f.store.rooms.size, 0);
  assert.equal(f.registry.preflightCalls.length, 0);
  assert.equal(f.registry.createCalls.length, 0);
});

test('rollback failure reports both the typed refusal and uncertain sentinel cleanup', async () => {
  const f = fixture();
  const collision = new OursError('NAME_TAKEN', 'external winner');
  f.registry.failCreate = collision;
  f.store.discardPendingProvisioning = async () => { throw new Error('disk refused rollback'); };
  await assert.rejects(create(f), (error) => error instanceof AggregateError
    && error.errors[0] === collision
    && /disk refused rollback/.test(String(error.errors[1])));
  assert.equal(f.store.rooms.size, 1, 'failed guarded cleanup must not claim zero residue');
});

test('restart restores the exact persisted room identity name', async () => {
    const f = fixture();
    const created = await f.service.createRoom({ name: 'Release room', goal: 'Ship', briefing: 'Brief' });
    f.registry.packets.clear();
    f.registry.restoreResult = new FakePacket(created.identity_name, created.identity_cid);
    const restarted = new RoomService(f.store, f.registry, {
      messageId: () => MESSAGE_IDS[0],
      now: () => TIMES[1],
    });

    const restored = await restarted.recoverPacket(created.room_id);
    assert.equal(restored.identity_name, created.identity_name);
    assert.equal(restored.identity_cid, created.identity_cid);
    assert.deepEqual(f.registry.restoreCalls.at(-1), {
      roomId: created.room_id,
      expectedAddress: `${created.identity_agent_id}@${created.identity_cid}`,
      identityName: created.identity_name,
      bio: undefined,
    });
});

test('explicit identity rebind handles hosted and startup-degraded rooms without creating identities', async () => {
  const f = fixture();
  const created = await create(f);
  const createCount = f.registry.createCalls.length;
  const hosted = await f.service.rebindIdentity(ROOM_ID);
  assert.deepEqual(hosted, {
    room_id: ROOM_ID, identity_name: created.identity_name, identity_cid: created.identity_cid, identity_agent_id: created.identity_agent_id,
    status: 'rebound', fanout: 'resumed',
  });
  assert.equal(f.registry.packets.get(ROOM_ID).rebindCalls, 1);

  f.registry.packets.clear();
  f.registry.restoreResult = new FakePacket(created.identity_name, created.identity_cid);
  const degraded = await f.service.rebindIdentity(ROOM_ID);
  assert.equal(degraded.status, 'rebound');
  assert.equal(f.registry.createCalls.length, createCount, 'established recovery must never create');
  assert.equal(f.registry.restoreCalls.at(-1).expectedAddress, `${created.identity_agent_id}@${created.identity_cid}`);
});

test('explicit identity rebind safely completes an empty-CID packet-pending sentinel', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('interrupted before identity creation');
  await assert.rejects(create(f), /interrupted before identity creation/);
  const pending = await f.store.load(ROOM_ID);
  assert.equal(pending.identity_cid, '');
  assert.equal(pending.status, 'packet_pending');

  const receipt = await f.service.rebindIdentity(ROOM_ID);
  const recovered = await f.store.load(ROOM_ID);
  assert.equal(receipt.status, 'rebound');
  assert.equal(recovered.identity_cid, '1'.repeat(64));
  assert.equal('status' in recovered, false);
  assert.deepEqual(f.registry.restoreCalls, [], 'an unproven sentinel must never be adopted through restore');
});

test('recovery migrates an installed overlength sentinel from its immutable identity suffix', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('installed failure before SDK identity creation');
  await assert.rejects(create(f), /installed failure/);
  const pending = await f.store.load(ROOM_ID);
  const originalCreationName = 'a'.repeat(64);
  await f.store.save({
    ...pending,
    room_name: 'Later mutable label',
    identity_name: `cowork:${originalCreationName}`,
  });
  const recovered = await f.service.recoverPacket(ROOM_ID);
  assert.equal(recovered.room_name, 'Later mutable label');
  assert.equal(recovered.identity_name, `cowork:${'a'.repeat(57)}`);
  assert.equal(recovered.identity_cid, '1'.repeat(64));
  assert.equal(f.registry.createCalls.at(-1).identityName, recovered.identity_name);
});

test('recovery collision preserves the corrected installed sentinel for operator remediation', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('installed failure before SDK identity creation');
  await assert.rejects(create(f), /installed failure/);
  const pending = await f.store.load(ROOM_ID);
  const corrected = `cowork:${'a'.repeat(57)}`;
  await f.store.save({ ...pending, identity_name: `cowork:${'a'.repeat(64)}` });
  f.registry.identityNames.add(corrected);
  await assert.rejects(f.service.recoverPacket(ROOM_ID), (error) => error instanceof RoomServiceError
    && error.cause instanceof OursError
    && error.cause.code === 'NAME_TAKEN');
  const retained = await f.store.load(ROOM_ID);
  assert.equal(retained.identity_name, corrected);
  assert.equal(retained.identity_cid, '');
  assert.equal(retained.status, 'packet_pending');
});

test('recovery never rewrites unsupported empty-CID legacy identity formats', async () => {
  for (const identityName of [`cowork-room-${ROOM_ID}`, `ours-cowork-${ROOM_ID}`]) {
    const f = fixture();
    f.store.rooms.set(ROOM_ID, {
      ...(await f.store.load(ROOM_ID).catch(() => ({
        version: 2,
        room_id: ROOM_ID,
        room_name: 'Legacy room',
        mission: { goal: 'Ship', briefing: 'Brief', briefing_version: 1 },
        role_briefings: {}, rest_roles: [], anonymous: false, quiet_membership: false,
        membership_epoch: 0, invites: [], seats: [], created_at: TIMES[0],
      }))),
      identity_name: identityName,
      identity_cid: '', identity_agent_id: '',
      state: 'provisioning',
      status: 'packet_pending',
    });
    f.store.records.set(ROOM_ID, []);
    await assert.rejects(
      f.service.recoverPacket(ROOM_ID),
      (error) => error instanceof RoomServiceError && error.cause instanceof LegacyCoworkStateError,
    );
    assert.equal((await f.store.load(ROOM_ID)).identity_name, identityName);
    assert.equal(f.registry.createCalls.length, 0);
  }
});

test('installed sentinel migration validates the retained prefix and ignores an invalid truncated tail', async () => {
  for (const scenario of [
    { title: `${'a'.repeat(51)}/${'z'.repeat(12)}`, valid: false },
    { title: `${'a'.repeat(57)}/${'z'.repeat(6)}`, valid: true },
  ]) {
    const f = fixture();
    f.registry.failCreate = new Error('installed failure before SDK identity creation');
    await assert.rejects(create(f), /installed failure/);
    const pending = await f.store.load(ROOM_ID);
    await f.store.save({ ...pending, identity_name: `cowork:${scenario.title}` });
    if (scenario.valid) {
      const recovered = await f.service.recoverPacket(ROOM_ID);
      assert.equal(recovered.identity_name, `cowork:${'a'.repeat(57)}`);
      assert.notEqual(recovered.identity_cid, '');
    } else {
      await assert.rejects(
        f.service.recoverPacket(ROOM_ID),
        (error) => error instanceof CoworkIdentityNameError && error.code === 'NAME_INVALID',
      );
      const retained = await f.store.load(ROOM_ID);
      assert.equal(retained.identity_name, `cowork:${scenario.title}`);
      assert.equal(retained.identity_cid, '');
      assert.equal(retained.status, 'packet_pending');
    }
  }
});

test('empty-CID rebind collision fails closed and close gives intentional recovery guidance', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('interrupted before identity creation');
  await assert.rejects(create(f), /interrupted before identity creation/);
  const pending = await f.store.load(ROOM_ID);
  f.registry.failCreate = new Error('shared daemon already contains unproven room identity');

  await assert.rejects(f.service.rebindIdentity(ROOM_ID), /will not adopt.*durably recorded address/i);
  assert.deepEqual(await f.store.load(ROOM_ID), pending);
  assert.deepEqual(f.registry.restoreCalls, []);
  assert.equal(f.registry.createCalls.length, 2, 'recovery makes one create attempt and never duplicates it');
  assert.equal(f.registry.packets.has(ROOM_ID), false);
  await assert.rejects(
    f.service.closeRoom(ROOM_ID),
    (error) => error instanceof RoomServiceError && /cannot close.*identity CID is unproven.*room rebind/i.test(error.message),
  );
  assert.deepEqual(await f.store.load(ROOM_ID), pending);
});

test('recoverRoom resumes the durable provisioning boundary with exactly one live packet', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('crash before live packet creation');
  await assert.rejects(create(f), /crash before live/);
  const provisional = await f.store.load(ROOM_ID);
  assert.equal(provisional.identity_cid, '');
  assert.equal(provisional.status, 'packet_pending');
  assert.equal(f.registry.packets.size, 0);

  const recovered = await f.service.recoverRoom(ROOM_ID);
  assert.equal(recovered.identity_cid, '1'.repeat(64));
  assert.equal(f.registry.packets.size, 1);
  assert.equal(f.registry.createCalls.length, 2);
});

test('metadata-boundary crash resumes the already provisioned packet without duplication', async () => {
  const f = fixture();
  let crashed = false;
  const interrupted = new RoomService(f.store, f.registry, {
    roomId: () => ROOM_ID,
    messageId: () => MESSAGE_IDS[0],
    now: () => TIMES[0],
    provisioningCheckpoint(stage) {
      if (!crashed && stage === 'metadata') {
        crashed = true;
        throw new Error('crash at metadata');
      }
    },
  });
  await assert.rejects(
    interrupted.createRoom({ goal: 'Ship the room', briefing: 'Read the mission.' }),
    /crash at metadata/,
  );
  assert.equal(f.registry.packets.size, 1);
  const recovered = await f.service.recoverPacket(ROOM_ID);
  assert.equal(recovered.identity_cid, '1'.repeat(64));
  assert.equal(f.registry.packets.size, 1);
  assert.equal(f.registry.createCalls.length, 1);
});

test('packet-pending recovery never restores or adopts an identity without a durable CID', async () => {
  const f = fixture();
  f.registry.failCreate = new Error('crash after metadata reservation');
  await assert.rejects(create(f), /metadata reservation/);
  const restored = new FakePacket(`cowork-room-${ROOM_ID}`, fixtureAddress('restored-from-live'));
  f.registry.restoreResult = restored;
  f.registry.failCreate = new Error('generated name already exists');
  const createCount = f.registry.createCalls.length;
  await assert.rejects(f.service.recoverRoom(ROOM_ID), /unproven.*will not adopt/i);
  assert.equal(f.registry.createCalls.length, createCount + 1);
  assert.deepEqual(f.registry.restoreCalls, []);
  assert.equal((await f.store.load(ROOM_ID)).identity_cid, '');
});

test('a crash-created orphan remains fail-closed until removal, then boot-style packet recovery creates anew', async () => {
  const f = fixture();
  let crashed = false;
  const interrupted = new RoomService(f.store, f.registry, {
    roomId: () => ROOM_ID,
    messageId: () => MESSAGE_IDS[0],
    now: () => TIMES[0],
    provisioningCheckpoint() {
      if (!crashed) {
        crashed = true;
        throw new Error('process lost after daemon identity creation');
      }
    },
  });
  await assert.rejects(
    interrupted.createRoom({ goal: 'Ship', briefing: 'Brief' }),
    /process lost/,
  );
  f.registry.packets.clear(); // new process cannot prove the prior in-memory create result
  f.registry.failCreate = new Error('shared daemon already contains unproven room identity');
  await assert.rejects(f.service.recoverPacket(ROOM_ID), /unproven.*will not adopt/i);
  assert.deepEqual(f.registry.restoreCalls, []);
  assert.equal((await f.store.load(ROOM_ID)).identity_cid, '');

  // Simulate the operator verifying and removing the orphan, then restarting
  // cowork: the boot recoverPacket phase creates rather than adopting it.
  f.registry.identityNames.delete((await f.store.load(ROOM_ID)).identity_name);
  f.registry.failCreate = undefined;
  const recovered = await f.service.recoverPacket(ROOM_ID);
  assert.equal(recovered.identity_cid, '1'.repeat(64));
  assert.equal('status' in recovered, false);
  assert.deepEqual(f.registry.restoreCalls, []);
});

test('recoverRoom never creates over an established CID when restore fails', async () => {
  for (const state of ['active', 'closing', 'provisioning']) {
    const f = fixture();
    await create(f);
    const created = await f.store.load(ROOM_ID);
    const established = {
      ...created,
      state,
      ...(state === 'active' ? { activated_at: TIMES[2] } : {}),
    };
    await f.store.save(established);
    f.registry.packets.clear();
    f.registry.restoreFailure = new Error(`injected ${state} restore failure`);
    const createCount = f.registry.createCalls.length;
    await assert.rejects(f.service.recoverRoom(ROOM_ID), new RegExp(`${state} restore failure`));
    assert.deepEqual(f.registry.restoreCalls, [{
      roomId: ROOM_ID,
      expectedAddress: `${established.identity_agent_id}@${established.identity_cid}`,
      identityName: established.identity_name,
      bio: undefined,
    }]);
    assert.equal(f.registry.createCalls.length, createCount, `${state} must be restore-only`);
    assert.deepEqual(await f.store.load(ROOM_ID), established, `${state} metadata must remain unchanged`);
  }
});

test('recoverRoom surfaces legacy SDK-state refusal without rename or reprovisioning', async () => {
  const f = fixture();
  const created = await create(f);
  const legacy = {
    ...created,
    identity_name: `cowork-room-${ROOM_ID}`,
  };
  await f.store.save(legacy);
  f.registry.packets.clear();
  f.registry.restoreFailure = new Error(
    `room "${ROOM_ID}" uses the pre-1.0 custom packet format; recreate the room and re-invite its participants`,
  );
  const createCount = f.registry.createCalls.length;

  await assert.rejects(f.service.recoverRoom(ROOM_ID), /pre-1\.0.*recreate.*re-invite/i);
  assert.deepEqual(f.registry.restoreCalls, [{
    roomId: ROOM_ID,
    expectedAddress: `${legacy.identity_agent_id}@${legacy.identity_cid}`,
    identityName: legacy.identity_name,
    bio: undefined,
  }]);
  assert.equal(f.registry.createCalls.length, createCount);
  assert.deepEqual(await f.store.load(ROOM_ID), legacy);
});

test('recoverRoom rejects a restored address mismatch without changing established metadata', async () => {
  for (const state of ['active', 'closing', 'provisioning']) {
    const f = fixture();
    await create(f);
    const created = await f.store.load(ROOM_ID);
    const established = {
      ...created,
      state,
      ...(state === 'active' ? { activated_at: TIMES[2] } : {}),
    };
    await f.store.save(established);
    f.registry.packets.clear();
    f.registry.restoreResult = new FakePacket(`cowork-room-${ROOM_ID}`, `cid-wrong-${state}`);
    const createCount = f.registry.createCalls.length;
    await assert.rejects(f.service.recoverRoom(ROOM_ID), /address mismatch/i);
    assert.deepEqual(f.registry.restoreCalls, [{
      roomId: ROOM_ID,
      expectedAddress: `${established.identity_agent_id}@${established.identity_cid}`,
      identityName: established.identity_name,
      bio: undefined,
    }]);
    assert.equal(f.registry.createCalls.length, createCount);
    assert.deepEqual(await f.store.load(ROOM_ID), established);
  }
});

test('invite passes the typed mode and persists metadata without the secret blob', async () => {
  const f = fixture();
  await create(f);
  const receipt = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 2 });
  const packet = f.registry.get(ROOM_ID);
  assert.deepEqual(packet.mintCalls, ['public']);
  assert.equal(receipt.blob, 'SECRET-BLOB-core-invite-1');
  assert.equal(receipt.invite.invite_id, 'core-invite-1');
  assert.equal(receipt.invite.mode, 'public');
  assert.equal(receipt.reusable, true);
  assert.equal(JSON.stringify(await f.store.load(ROOM_ID)).includes('SECRET-BLOB'), false);
  await assert.rejects(
    f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'x', min_accepts: 1, invite_id: 'forged' }),
    /unrecognized|invalid/i,
  );
  assert.deepEqual(packet.mintCalls, ['public']);
});

test('revoke calls the packet once and repeated revocation is idempotent', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'builder', min_accepts: 1 });
  const first = await f.service.revokeInvite(ROOM_ID, invite.invite_id);
  const second = await f.service.revokeInvite(ROOM_ID, invite.invite_id);
  assert.equal(first.state, 'revoked');
  assert.deepEqual(second, first);
  assert.deepEqual(f.registry.get(ROOM_ID).revokeCalls, [invite.invite_id]);
});

test('revoke rejects closing and closed rooms before calling core', async () => {
  for (const state of ['closing', 'closed']) {
    const f = fixture();
    await create(f);
    const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'builder', min_accepts: 1 });
    const packet = f.registry.get(ROOM_ID);
    const room = await f.store.load(ROOM_ID);
    await f.store.save({ ...room, state, ...(state === 'closed' ? { closed_at: TIMES[3] } : {}) });
    await assert.rejects(f.service.revokeInvite(ROOM_ID, invite.invite_id), new RegExp(state));
    assert.deepEqual(packet.revokeCalls, []);
  }
});

test('revoking a replacement source cascades pending child first and retry converges after failure', async () => {
  const f = fixture();
  await create(f);
  const original = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const [receipt] = await f.service.recoverInvites(ROOM_ID);
  packet.revokeCalls.length = 0;
  packet.revokeFailures.set(original.invite.invite_id, new Error('injected source revoke failure'));

  await assert.rejects(f.service.revokeInvite(ROOM_ID, original.invite.invite_id), /source revoke failure/);
  assert.deepEqual(packet.revokeCalls, [receipt.invite.invite_id, original.invite.invite_id]);
  let stored = await f.store.load(ROOM_ID);
  assert.equal(stored.invites.find((invite) => invite.invite_id === original.invite.invite_id).state, 'replacement_required');
  assert.equal(stored.invites.find((invite) => invite.invite_id === receipt.invite.invite_id).state, 'receipt_pending');

  const revoked = await f.service.revokeInvite(ROOM_ID, original.invite.invite_id);
  assert.equal(revoked.state, 'revoked');
  assert.deepEqual(packet.revokeCalls, [
    receipt.invite.invite_id, original.invite.invite_id,
    receipt.invite.invite_id, original.invite.invite_id,
  ]);
  stored = await f.store.load(ROOM_ID);
  assert.equal(stored.invites.find((invite) => invite.invite_id === original.invite.invite_id).state, 'revoked');
  const child = stored.invites.find((invite) => invite.invite_id === receipt.invite.invite_id);
  assert.equal(child.state, 'revoked');
  assert.equal(child.recovery_of, original.invite.invite_id);
  await f.service.revokeInvite(ROOM_ID, original.invite.invite_id);
  assert.equal(packet.revokeCalls.length, 4, 'committed cascade replay must have no effects');
});

test('recovery persists a pending descriptor, rotates a lost receipt, and confirms idempotently', async () => {
  const f = fixture();
  await create(f);
  const original = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 2 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = []; // faithful recreation: the public-invite secret is absent

  const [lostReceipt] = await f.service.recoverInvites(ROOM_ID);
  assert.equal(lostReceipt.recovery_of, original.invite.invite_id);
  assert.equal(lostReceipt.invite.invite_id, 'core-invite-2');
  let stored = await f.store.load(ROOM_ID);
  assert.equal(stored.invites.find((invite) => invite.invite_id === original.invite.invite_id).state, 'replacement_required');
  assert.deepEqual(stored.invites.find((invite) => invite.invite_id === 'core-invite-2'), {
    ...lostReceipt.invite,
    state: 'receipt_pending',
    recovery_of: original.invite.invite_id,
    recovery_confirmed: false,
  });
  assert.equal(JSON.stringify(stored).includes('SECRET-BLOB'), false);

  // The first response was lost before confirm. Retry must invalidate that
  // inaccessible blob and return a freshly persisted descriptor/blob pair.
  const [receipt] = await f.service.recoverInvites(ROOM_ID);
  assert(packet.revokeCalls.includes('core-invite-2'));
  assert.equal(receipt.invite.invite_id, 'core-invite-3');
  assert.equal(receipt.blob, 'SECRET-BLOB-core-invite-3');
  stored = await f.store.load(ROOM_ID);
  assert.equal(stored.invites.find((invite) => invite.invite_id === 'core-invite-2').state, 'revoked');
  assert.equal(stored.invites.find((invite) => invite.invite_id === 'core-invite-3').state, 'receipt_pending');

  const confirmed = await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id);
  assert.equal(confirmed.state, 'live');
  assert.equal(confirmed.recovery_of, original.invite.invite_id);
  assert.equal(confirmed.recovery_confirmed, true);
  const replay = await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id);
  assert.deepEqual(replay, confirmed);
  stored = await f.store.load(ROOM_ID);
  assert.equal(stored.invites.find((invite) => invite.invite_id === original.invite.invite_id).state, 'revoked');
  assert.equal(stored.invites.find((invite) => invite.invite_id === 'core-invite-3').state, 'live');
});

test('confirm replay requires exact durable lineage and one-time consumption retains it', async () => {
  const f = fixture();
  await create(f);
  const original = await f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'builder', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const [receipt] = await f.service.recoverInvites(ROOM_ID);
  await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id);
  await assert.rejects(
    f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, 'not-this-recovery'),
    /lineage|pointer|descriptor/i,
  );

  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];
  packet.invites = packet.invites.filter((invite) => invite.invite_id !== receipt.invite.invite_id);
  const reconciled = await f.service.reconcileRoom(ROOM_ID);
  const consumed = reconciled.invites.find((invite) => invite.invite_id === receipt.invite.invite_id);
  assert.equal(consumed.state, 'consumed');
  assert.equal(consumed.recovery_of, original.invite.invite_id);
  assert.equal(consumed.recovery_confirmed, true);
  assert.deepEqual(
    await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id),
    consumed,
  );
});

test('discarded pending lineage cannot admit or satisfy confirm after rotation/cascade', async () => {
  const f = fixture();
  await create(f);
  const original = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const [discarded] = await f.service.recoverInvites(ROOM_ID);
  await f.service.recoverInvites(ROOM_ID); // rotates discarded to revoked/unconfirmed

  packet.contacts = [{ name: 'Discarded contact', address: fixtureAddress('discarded') }];
  let room = await f.service.reconcileRoom(ROOM_ID);
  const retired = room.invites.find((invite) => invite.invite_id === discarded.invite.invite_id);
  assert.equal(retired.state, 'revoked');
  assert.equal(retired.recovery_confirmed, false);
  assert.deepEqual(room.seats, [], 'a discarded pending blob must never authorize a seat');

  const latestPending = room.invites.find((invite) =>
    invite.state === 'receipt_pending' && invite.recovery_of === original.invite.invite_id);
  await f.service.revokeInvite(ROOM_ID, original.invite.invite_id); // cascade latest pending + source
  await assert.rejects(
    f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, latestPending.invite_id),
    /confirm|lineage|pointer|state/i,
  );
  room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.invites.find((invite) => invite.invite_id === latestPending.invite_id).recovery_confirmed, false);
});

test('confirmed then revoked recovery lineage cannot admit future SDK contacts but remains replay-valid', async () => {
  const f = fixture();
  await create(f);
  const original = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'confirmed-role', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const [receipt] = await f.service.recoverInvites(ROOM_ID);
  await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id);
  await f.service.revokeInvite(ROOM_ID, receipt.invite.invite_id);

  packet.contacts = [{ name: 'Accepted before confirmed revoke', address: fixtureAddress('confirmed') }];
  const room = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(room.seats, []);
  const revoked = room.invites.find((invite) => invite.invite_id === receipt.invite.invite_id);
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.recovery_confirmed, true);
  assert.deepEqual(
    await f.service.confirmRecoveredInvite(ROOM_ID, original.invite.invite_id, receipt.invite.invite_id),
    revoked,
  );
});

test('an older SDK retains single-live compatibility until invite provenance is available', async () => {
  const f = fixture();
  await create(f);
  const first = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'first-role', min_accepts: 1 });
  await assert.rejects(
    f.service.createInvite(ROOM_ID, { mode: 'public', role: 'second-role', min_accepts: 1 }),
    /does not expose authenticated invite provenance/i,
  );
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'First contact', address: fixtureAddress('first') }];
  const room = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(room.seats.map((seat) => [seat.identity, seat.role]), [[fixtureAddress('first'), 'first-role']]);
  await f.service.revokeInvite(ROOM_ID, first.invite.invite_id);
  const second = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'second-role', min_accepts: 1 });
  assert.equal(second.invite.role, 'second-role');
});

test('concurrent invites admit each authenticated contact into its exact role independent of contact order', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  packet.supportsInviteProvenance = true;
  const builder = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const reviewer = await f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'reviewer', min_accepts: 1 });
  packet.contacts = [
    {
      name: 'Reviewer', address: fixtureAddress('reviewer'),
      accepted_via_invite_id: reviewer.invite.invite_id,
    },
    {
      name: 'Builder', address: fixtureAddress('builder'),
      accepted_via_invite_id: builder.invite.invite_id,
    },
  ];

  const room = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(room.seats.map((seat) => [seat.identity, seat.role, seat.invite_id]), [
    [fixtureAddress('reviewer'), 'reviewer', reviewer.invite.invite_id],
    [fixtureAddress('builder'), 'builder', builder.invite.invite_id],
  ]);
  assert.deepEqual(room.invites.find((invite) => invite.invite_id === builder.invite.invite_id).accepted_cids, [fixtureAddress('builder')]);
  assert.deepEqual(room.invites.find((invite) => invite.invite_id === reviewer.invite.invite_id).accepted_cids, [fixtureAddress('reviewer')]);
  assert.equal(room.invites.find((invite) => invite.invite_id === reviewer.invite.invite_id).state, 'consumed');
});

test('authenticated provenance fails closed for missing, unknown, revoked, and pending invite IDs', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  packet.supportsInviteProvenance = true;
  const live = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'live-role', min_accepts: 1 });
  const revoked = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'revoked-role', min_accepts: 1 });
  await f.service.revokeInvite(ROOM_ID, revoked.invite.invite_id);
  packet.contacts = [
    { name: 'Legacy', address: fixtureAddress('missing') },
    { name: 'Unknown', address: fixtureAddress('unknown'), accepted_via_invite_id: 'unknown-invite' },
    { name: 'Revoked', address: fixtureAddress('revoked'), accepted_via_invite_id: revoked.invite.invite_id },
    { name: 'Valid', address: fixtureAddress('valid'), accepted_via_invite_id: live.invite.invite_id },
  ];
  const room = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(room.seats.map((seat) => seat.identity), [fixtureAddress('valid')]);
});

test('ambiguous recovery save revokes/records the pending replacement and retry converges', async () => {
  const f = fixture();
  await create(f);
  await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  let failReplacementReply = true;
  f.store.afterSave = (room) => {
    if (failReplacementReply && room.invites.some((invite) => invite.invite_id === 'core-invite-2' && invite.state === 'receipt_pending')) {
      failReplacementReply = false;
      throw new Error('injected post-save pre-reply failure');
    }
  };
  await assert.rejects(f.service.recoverInvites(ROOM_ID), /post-save pre-reply/);
  assert(packet.revokeCalls.includes('core-invite-2'), 'the unrecorded blob must be invalidated when possible');
  assert.notEqual((await f.store.load(ROOM_ID)).invites.find((invite) => invite.invite_id === 'core-invite-2')?.state, 'live');

  f.store.afterSave = undefined;
  const retried = await f.service.recoverInvites(ROOM_ID);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].invite.invite_id, 'core-invite-3');
  assert.equal(retried[0].blob, 'SECRET-BLOB-core-invite-3');
});

test('receipt-pending IDs never admit seats and survive startup reconciliation as known descriptors', async () => {
  const f = fixture();
  await create(f);
  await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const [receipt] = await f.service.recoverInvites(ROOM_ID);
  const revokeCount = packet.revokeCalls.length;
  packet.contacts = [{ name: 'Pending Alice', address: fixtureAddress('pending') }];

  const reconciled = await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(reconciled.seats, []);
  assert.equal(reconciled.invites.find((invite) => invite.invite_id === receipt.invite.invite_id).state, 'receipt_pending');
  assert.equal(packet.revokeCalls.length, revokeCount, 'startup reconcile must not treat pending as an orphan');
});

test('reconciliation revokes a core invite orphaned before its metadata save', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [{ invite_id: 'orphan-after-crash', mode: 'public' }];
  await f.service.reconcileRoom(ROOM_ID);
  assert(packet.revokeCalls.includes('orphan-after-crash'));
  assert.equal((await f.store.load(ROOM_ID)).invites.length, 0);
});

test('legacy single-live admission deduplicates contacts while preserving its configured role', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'trusted-looking label', min_accepts: 2 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [
    { name: 'core-invite-1', address: fixtureAddress('no-origin') },
    { name: 'Admin', address: fixtureAddress('wrong-via') },
    { name: 'Same Role', address: fixtureAddress('wrong-invite') },
    { name: 'Alice', address: fixtureAddress('alice') },
    { name: 'Alice duplicate', address: fixtureAddress('alice') },
  ];
  const room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.seats.length, 4);
  assert(room.seats.every((seat) => seat.role === 'trusted-looking label' && seat.invite_id === invite.invite_id));
  assert.deepEqual(room.invites[0].accepted_cids.sort(), [
    fixtureAddress('no-origin'), fixtureAddress('wrong-via'), fixtureAddress('wrong-invite'), fixtureAddress('alice'),
  ].sort());
  assert.equal(room.state, 'active');
});

test('live contact acceptance admits and activates before immediate intake without manual recovery', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];

  await Promise.all([
    f.service.notifyRoom(ROOM_ID, 'contact_accepted'),
    f.service.notifyRoom(ROOM_ID, 'message_received'),
    f.service.notifyRoom(ROOM_ID, 'contact_accepted'),
  ]);

  const room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.state, 'active');
  assert.deepEqual(room.seats.map((seat) => [seat.identity, seat.role]), [[fixtureAddress('alice'), 'reviewer']]);
  assert.deepEqual(room.invites[0].accepted_cids, [fixtureAddress('alice')]);
  const records = await f.service.history(ROOM_ID);
  assert.equal(records.filter((record) => record.kind === 'message' && record.category === 'briefing').length, 1);
  assert.equal(records.filter((record) => record.kind === 'relay_intent').length, 1);
  assert.equal(records.filter((record) => record.kind === 'relay_result').length, 1);
});

test('activation requires every non-revoked requirement and at least one unique seat', async () => {
  const f = fixture();
  await create(f);
  const required = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 2 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];
  assert.equal((await f.service.reconcileRoom(ROOM_ID)).state, 'provisioning');

  packet.contacts.push({ name: 'Bob', address: fixtureAddress('bob') });
  const active = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(active.state, 'active');
  assert(active.activated_at);
  const briefing = (await f.store.read(ROOM_ID)).filter((record) => record.kind === 'message');
  assert.equal(briefing.length, 1);
  assert.equal(briefing[0].category, 'briefing');
  assert.equal(briefing[0].text, 'Read the mission.');
  assert.deepEqual(briefing[0].recipient_identities, [fixtureAddress('alice'), fixtureAddress('bob')]);
});

test('a seat admitted after activation gets a new durable briefing and duplicate CID gets none', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];
  await f.service.reconcileRoom(ROOM_ID);

  packet.contacts.push({ name: 'Alice again', address: fixtureAddress('alice') }, { name: 'Bob', address: fixtureAddress('bob') });
  const afterLateJoin = await f.service.reconcileRoom(ROOM_ID);
  await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(afterLateJoin.seats.map((seat) => seat.identity), [fixtureAddress('alice'), fixtureAddress('bob')]);
  const records = await f.store.read(ROOM_ID);
  const briefings = records.filter((record) => record.kind === 'message');
  assert.equal(briefings.length, 2);
  const lateIntents = records.filter((record) => record.kind === 'relay_intent' && record.message_id === briefings[1].message_id);
  assert.deepEqual(lateIntents.map((record) => record.recipient_identity), [fixtureAddress('bob')]);
  assert.deepEqual(briefings[1].recipient_identities, [fixtureAddress('bob')]);
});

test('activation resumes after crashes between briefing, intents, and metadata without duplication', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];

  let failIntent = true;
  f.store.beforeAppend = (draft) => {
    if (failIntent && draft.kind === 'relay_intent') {
      failIntent = false;
      throw new Error('crash after briefing append');
    }
  };
  await assert.rejects(f.service.reconcileRoom(ROOM_ID), /crash after briefing/);
  assert.equal((await f.store.read(ROOM_ID)).filter((record) => record.kind === 'message').length, 1);
  assert.equal((await f.store.load(ROOM_ID)).state, 'provisioning');

  f.store.beforeAppend = undefined;
  let failActivationSave = true;
  f.store.beforeSave = (room) => {
    if (failActivationSave && room.state === 'active') {
      failActivationSave = false;
      throw new Error('crash after intent append');
    }
  };
  await assert.rejects(f.service.reconcileRoom(ROOM_ID), /crash after intent/);
  f.store.beforeSave = undefined;
  const active = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(active.state, 'active');
  const records = await f.store.read(ROOM_ID);
  assert.equal(records.filter((record) => record.kind === 'message').length, 1);
  assert.equal(records.filter((record) => record.kind === 'relay_intent').length, 1);
});

test('a seat appearing after activation briefing fsync gets a distinct exact-snapshot briefing on recovery', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];
  let fail = true;
  f.store.beforeAppend = (draft) => {
    if (fail && draft.kind === 'relay_intent') {
      fail = false;
      throw new Error('crash after exact briefing snapshot');
    }
  };
  await assert.rejects(f.service.reconcileRoom(ROOM_ID), /exact briefing snapshot/);

  packet.contacts.push({ name: 'Bob', address: fixtureAddress('bob') });
  f.store.beforeAppend = undefined;
  assert.equal((await f.service.reconcileRoom(ROOM_ID)).state, 'active');
  const records = await f.store.read(ROOM_ID);
  const briefings = records.filter((record) => record.kind === 'message');
  assert.deepEqual(briefings.map((message) => message.recipient_identities), [[fixtureAddress('alice')], [fixtureAddress('bob')]]);
  assert.deepEqual(records.filter((record) => record.kind === 'relay_intent')
    .map((intent) => intent.recipient_identity), [fixtureAddress('alice'), fixtureAddress('bob')]);
});

test('concurrent reconciliation and a late-seat save retry produce one seat and one late briefing', async () => {
  const f = fixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const packet = f.registry.get(ROOM_ID);
  packet.contacts = [{ name: 'Alice', address: fixtureAddress('alice') }];
  await Promise.all([f.service.reconcileRoom(ROOM_ID), f.service.reconcileRoom(ROOM_ID)]);
  assert.equal((await f.service.participants(ROOM_ID)).length, 1);

  packet.contacts.push({ name: 'Bob', address: fixtureAddress('bob') });
  let failLateSeatSave = true;
  f.store.beforeSave = (room) => {
    if (failLateSeatSave && room.seats.some((seat) => seat.identity === fixtureAddress('bob'))) {
      failLateSeatSave = false;
      throw new Error('crash after late briefing intent');
    }
  };
  await assert.rejects(f.service.reconcileRoom(ROOM_ID), /late briefing intent/);
  f.store.beforeSave = undefined;
  await Promise.all([f.service.reconcileRoom(ROOM_ID), f.service.reconcileRoom(ROOM_ID)]);
  const room = await f.service.showRoom(ROOM_ID);
  assert.deepEqual(room.seats.map((seat) => seat.identity), [fixtureAddress('alice'), fixtureAddress('bob')]);
  const records = await f.store.read(ROOM_ID);
  assert.equal(records.filter((record) => record.kind === 'message').length, 2);
  assert.equal(records.filter((record) => record.kind === 'relay_intent' && record.recipient_identity === fixtureAddress('bob')).length, 1);
});

test('projections update settings and page numeric history without exposing invite blobs', async () => {
  const f = fixture();
  const created = await f.service.createRoom({ name: 'Initial room', goal: 'Ship', briefing: 'Brief' });
  await f.service.createInvite(ROOM_ID, { mode: 'one_time', role: 'builder', min_accepts: 1 });
  const updated = await f.service.updateRoom(ROOM_ID, { name: '  Renamed room  ', status: 'working', goal: 'New goal' });
  assert.equal(updated.room_name, 'Renamed room');
  assert.equal(updated.identity_name, created.identity_name, 'display rename must not churn the SDK identity');
  assert.equal(updated.identity_cid, created.identity_cid, 'display rename must not change authentication authority');
  assert.equal(updated.status, 'working');
  assert.equal(updated.mission.goal, 'New goal');
  assert.equal((await f.service.listRooms()).length, 1);
  assert.equal((await f.service.showRoom(ROOM_ID)).room_id, ROOM_ID);
  assert.deepEqual(await f.service.participants(ROOM_ID), []);
  assert.deepEqual(await f.service.history(ROOM_ID, { after: 0, limit: 10 }), []);
  assert.equal(JSON.stringify(await f.service.showRoom(ROOM_ID)).includes('SECRET-BLOB'), false);
});

test('history returns byte-bounded short pages whose last sequence is a usable continuation cursor', async () => {
  const f = fixture();
  await create(f);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0xa5);
  const base64 = bytes.toString('base64');
  const records = f.store.records.get(ROOM_ID);
  for (let index = 1; index <= 2; index += 1) {
    records.push({
      version: 1, room_id: ROOM_ID, seq: index, record_id: `${ROOM_ID}:${index}`, at: TIMES[0],
      kind: 'file', file_id: MESSAGE_IDS[index - 1],
      author: { identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder' },
      filename: `maximum-${index}.bin`, mime: 'application/octet-stream', size: bytes.length,
      sha256: 'a'.repeat(64), data_base64: base64, recipient_identities: [], source_file_id: index,
    });
  }

  const first = await f.service.history(ROOM_ID, { after: 0, limit: 2 });
  assert.equal(first.length, 1, 'two maximum files must not share one transport page');
  assert(Buffer.byteLength(JSON.stringify(first), 'utf8') <= MAX_HISTORY_PAGE_BYTES);
  const second = await f.service.history(ROOM_ID, { after: first.at(-1).seq, limit: 1 });
  assert.equal(second.length, 1);
  assert.equal(second[0].seq, 2);
  assert.deepEqual(await f.service.history(ROOM_ID, { after: second[0].seq, limit: 1 }), []);
});

// ---- Common and role briefing delivery -------------------------------------

function evolutionFixture(options = {}) {
  const store = new MemoryStore();
  const registry = new FakeRegistry();
  let messageIndex = 0;
  let tick = 0;
  const service = new RoomService(store, registry, {
    roomId: () => ROOM_ID,
    messageId: () => `01jz6y7n8p9q0r1s2t3v4w6${String(messageIndex++).padStart(3, '0')}`.slice(0, 26),
    now: () => new Date(Date.UTC(2026, 7, 2, 10, 11, 12, tick++)).toISOString(),
    ...options,
  });
  return { store, registry, service };
}

async function admit(f, invite, cid, name, at = '2026-08-02T10:20:00.000Z') {
  const packet = f.registry.get(ROOM_ID);
  packet.contacts.push({ name, address: cid });
  return f.service.reconcileRoom(ROOM_ID);
}

function briefingsOf(records, category) {
  return records.filter((record) => record.kind === 'message' && record.category === category);
}

function intentsFor(records, messageId) {
  return records.filter((record) => record.kind === 'relay_intent' && record.message_id === messageId)
    .map((record) => record.recipient_identity);
}

test('activation delivers the common briefing and the seat role briefing exactly once', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common mission.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Review the diffs.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await f.service.reconcileRoom(ROOM_ID);

  const records = await f.store.read(ROOM_ID);
  const common = briefingsOf(records, 'briefing');
  const roled = briefingsOf(records, 'role_briefing');
  assert.equal(common.length, 1);
  assert.equal(common[0].briefing_version, 1);
  assert.equal(common[0].text, 'Common mission.');
  assert.deepEqual(common[0].recipient_identities, [fixtureAddress('alice')]);
  assert.equal(roled.length, 1);
  assert.equal(roled[0].briefing_role, 'reviewer');
  assert.equal(roled[0].briefing_version, 1);
  assert.equal(roled[0].text, 'Review the diffs.');
  assert.deepEqual(roled[0].recipient_identities, [fixtureAddress('alice')]);
  assert.deepEqual(intentsFor(records, common[0].message_id), [fixtureAddress('alice')]);
  assert.deepEqual(intentsFor(records, roled[0].message_id), [fixtureAddress('alice')]);
  // the room voice authors both
  assert.equal(common[0].author.role, 'room');
  assert.equal(roled[0].author.role, 'room');
});

test('a role without a briefing gets only the common briefing and no failure', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common mission.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'writer', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  const records = await f.store.read(ROOM_ID);
  assert.equal(briefingsOf(records, 'briefing').length, 1);
  assert.equal(briefingsOf(records, 'role_briefing').length, 0);
});

test('late seats receive both briefings at their current versions once', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common v1.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Role v1.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');

  // bump both briefings after activation
  await f.service.updateRoom(ROOM_ID, { briefing: 'Common v2.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Role v2.' });

  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:30:00.000Z');
  await f.service.reconcileRoom(ROOM_ID);

  const records = await f.store.read(ROOM_ID);
  const common = briefingsOf(records, 'briefing');
  const roled = briefingsOf(records, 'role_briefing');
  // v1 to alice, v2 re-delivery to alice, v2 to late bob
  assert.deepEqual(
    common.map((message) => [message.briefing_version, message.recipient_identities]),
    [[1, [fixtureAddress('alice')]], [2, [fixtureAddress('alice')]], [2, [fixtureAddress('bob')]]],
  );
  assert.deepEqual(
    roled.map((message) => [message.briefing_version, message.recipient_identities]),
    [[1, [fixtureAddress('alice')]], [2, [fixtureAddress('alice')]], [2, [fixtureAddress('bob')]]],
  );
  assert.equal(common.at(-1).text, 'Common v2.');
  assert.equal(roled.at(-1).text, 'Role v2.');
});

test('briefing version bumps re-deliver exactly to the affected seats', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common v1.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Reviewer v1.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'writer', text: 'Writer v1.' });
  const { invite: reviewerInvite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  await admit(f, reviewerInvite, fixtureAddress('alice'), 'Alice');
  await f.service.revokeInvite(ROOM_ID, reviewerInvite.invite_id);
  const { invite: writerInvite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'writer', min_accepts: 1 });
  await admit(f, writerInvite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');

  // reviewer-only bump touches only alice
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Reviewer v2.' });
  let records = await f.store.read(ROOM_ID);
  const reviewerV2 = briefingsOf(records, 'role_briefing')
    .filter((message) => message.briefing_role === 'reviewer' && message.briefing_version === 2);
  assert.deepEqual(reviewerV2.map((message) => message.recipient_identities), [[fixtureAddress('alice')]]);
  assert.equal(briefingsOf(records, 'role_briefing')
    .filter((message) => message.briefing_role === 'writer').length, 1);

  // common bump touches everyone
  await f.service.updateRoom(ROOM_ID, { briefing: 'Common v2.' });
  records = await f.store.read(ROOM_ID);
  const commonV2 = briefingsOf(records, 'briefing').filter((message) => message.briefing_version === 2);
  assert.equal(commonV2.length, 1);
  assert.deepEqual([...commonV2[0].recipient_identities].sort(), [fixtureAddress('alice'), fixtureAddress('bob')]);

  // setting identical text is a no-op, not a version bump
  const before = (await f.store.read(ROOM_ID)).length;
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Reviewer v2.' });
  await f.service.updateRoom(ROOM_ID, { briefing: 'Common v2.' });
  assert.equal((await f.store.read(ROOM_ID)).length, before);
  const room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.mission.briefing_version, 2);
  assert.equal(room.role_briefings.reviewer.version, 2);
});

test('role briefing authoring is operator-gated state with delete support', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const set = await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Role v1.' });
  assert.equal(set.role_briefings.reviewer.version, 1);
  assert.equal(set.role_briefings.reviewer.text, 'Role v1.');
  const removed = await f.service.deleteRoleBriefing(ROOM_ID, { role: 'reviewer' });
  assert.equal(removed.role_briefings.reviewer, undefined);
  // deleting an absent role briefing is an explicit error
  await assert.rejects(f.service.deleteRoleBriefing(ROOM_ID, { role: 'reviewer' }), /no role briefing/i);
  // closed rooms refuse briefing authoring
  f.store.rooms.get(ROOM_ID).state = 'closed';
  f.store.rooms.get(ROOM_ID).closed_at = '2026-08-02T11:00:00.000Z';
  await assert.rejects(f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'x' }), /closing|closed/i);
});

test('a crash between role-briefing append and its intent re-drives without duplication', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common mission.' });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'reviewer', text: 'Role v1.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });

  let armed = true;
  f.store.beforeAppend = (draft) => {
    if (armed && draft.kind === 'relay_intent') {
      const messages = f.store.records.get(ROOM_ID).filter((record) =>
        record.kind === 'message' && record.category === 'role_briefing');
      if (messages.some((message) => message.message_id === draft.message_id)) {
        armed = false;
        throw new Error('crash after role briefing append');
      }
    }
  };
  const packet = f.registry.get(ROOM_ID);
  packet.contacts.push({ name: 'Alice', address: fixtureAddress('alice') });
  await assert.rejects(f.service.reconcileRoom(ROOM_ID), /crash after role briefing/);

  f.store.beforeAppend = undefined;
  await f.service.reconcileRoom(ROOM_ID);
  await f.service.reconcileRoom(ROOM_ID);
  const records = await f.store.read(ROOM_ID);
  const roled = briefingsOf(records, 'role_briefing');
  assert.equal(roled.length, 1);
  assert.deepEqual(intentsFor(records, roled[0].message_id), [fixtureAddress('alice')]);
  const common = briefingsOf(records, 'briefing');
  assert.equal(common.length, 1);
  assert.deepEqual(intentsFor(records, common[0].message_id), [fixtureAddress('alice')]);
});

// ---- Participant removal ---------------------------------------------------

function membershipRecords(records) {
  return {
    intents: records.filter((record) => record.kind === 'membership_intent'),
    results: records.filter((record) => record.kind === 'membership_result'),
    notices: records.filter((record) => record.kind === 'message' && record.category === 'membership'),
  };
}

test('removeParticipant directly severs the channel, bumps the epoch once, and announces', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  const packet = f.registry.get(ROOM_ID);
  packet.removeContactCalls = packet.removeContactCalls ?? [];
  const epochBefore = (await f.service.showRoom(ROOM_ID)).membership_epoch;

  const receipt = await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  assert.equal(receipt.status, 'queued');
  assert.equal(receipt.notified, true);
  assert.equal(receipt.key_material_retained, true);

  const room = await f.service.showRoom(ROOM_ID);
  const seat = room.seats.find((candidate) => candidate.identity === fixtureAddress('alice'));
  assert.equal(seat.state, 'removed');
  assert.equal(typeof seat.removed_at, 'string');
  assert.equal(seat.removed_epoch, epochBefore + 1);
  assert.equal(room.membership_epoch, epochBefore + 1);

  const records = await f.store.read(ROOM_ID);
  const { intents, results, notices } = membershipRecords(records);
  assert.equal(intents.length, 0);
  assert.equal(results.length, 0);

  // announcement goes to the remaining active seats only, epoch stamped
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].recipient_identities, [fixtureAddress('bob')]);
  assert.deepEqual(notices[0].membership, { action: 'remove', alias: 'Alice', role: 'builder', epoch: epochBefore + 1 });
  assert.equal(notices[0].author.role, 'room');

  // fan-out after removal excludes the removed seat
  await f.service.postMessage(ROOM_ID, { text: 'After removal.' });
  const chat = (await f.store.read(ROOM_ID)).filter((record) =>
    record.kind === 'message' && record.category === 'chat').at(-1);
  assert.deepEqual(chat.recipient_identities, [fixtureAddress('bob')]);

  // Repeating a completed removal is a successful no-op.
  const repeated = await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  assert.equal(repeated.status, 'already_absent');
  assert.equal(repeated.epoch, epochBefore + 1);
  assert.deepEqual(packet.removeContactCalls, [fixtureAddress('alice')]);
  assert.equal((await f.service.showRoom(ROOM_ID)).membership_epoch, epochBefore + 1);
});

test('runtime membership commands authorize by trusted CID, redact the roster, and retry from room state', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'builder', min_accepts: 1,
  });
  await admit(f, invite, ALICE_CID, 'Alice');
  await admit(f, invite, BOB_CID, 'Bob', '2026-08-02T10:21:00.000Z');
  const packet = f.registry.get(ROOM_ID);
  const roomBefore = await f.service.showRoom(ROOM_ID);
  const alice = roomBefore.seats.find((seat) => seat.identity === ALICE_CID);
  const bob = roomBefore.seats.find((seat) => seat.identity === BOB_CID);
  const aliceContext = Object.freeze({
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('alice'),
    sender_name: 'Bob (spoofed)',
    request_wire_id: 'wire-remove-alice-1',
  });

  assert.deepEqual(await packet.runtimeCommands.listMembers({}, aliceContext), {
    ok: false, error: 'unauthorized',
  }, 'active membership alone is never a command grant');
  await assert.rejects(f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: OUTSIDER_CID, command: 'list-members',
  }), /not an active room identity/);
  await assert.rejects(f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: 'Alice', command: 'list-members',
  }), /must be an address <agentId>@<principalCid>/);
  assert.deepEqual(await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID.toLowerCase(), command: 'list-members',
  }), [{ caller_cid: ALICE_CID, command: 'list-members' }]);
  assert.deepEqual(await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'list-members',
  }), [{ caller_cid: ALICE_CID, command: 'list-members' }], 'grant is idempotent');

  const listed = await packet.runtimeCommands.listMembers({}, aliceContext);
  assert.deepEqual(listed, {
    ok: true,
    membership_epoch: roomBefore.membership_epoch,
    members: roomBefore.seats.map((seat) => ({
      participant_id: seat.participant_id,
      role: seat.role,
      state: seat.state,
    })),
  });
  const serialized = JSON.stringify(listed);
  for (const secret of [ALICE_CID, BOB_CID, 'Alice', 'Bob', 'invite_id', 'accepted_at']) {
    assert.equal(serialized.includes(secret), false, `list result leaked ${secret}`);
  }
  assert.deepEqual(await packet.runtimeCommands.listMembers({}, {
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider'), sender_name: 'Alice', request_wire_id: 'wire-list-outsider',
  }), { ok: false, error: 'unauthorized' });

  const baseRequest = {
    participant_id: alice.participant_id,
    expected_membership_epoch: roomBefore.membership_epoch,
    confirm: true,
  };
  assert.deepEqual(await packet.runtimeCommands.removeMember({ ...baseRequest, confirm: false }, aliceContext), {
    ok: false, error: 'invalid_request',
  });
  assert.deepEqual(await packet.runtimeCommands.removeMember(baseRequest, {
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider'), sender_name: 'Alice', request_wire_id: 'wire-remove-outsider',
  }), { ok: false, error: 'unauthorized' });
  assert.equal(membershipRecords(await f.store.read(ROOM_ID)).intents.length, 0);
  assert.deepEqual(await packet.runtimeCommands.removeMember(baseRequest, aliceContext), {
    ok: false, error: 'unauthorized',
  }, 'list-members does not grant remove-member');
  await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'remove-member',
  });
  assert.deepEqual(await f.service.runtimeCommandGrants(ROOM_ID), [
    { caller_cid: ALICE_CID, command: 'list-members' },
    { caller_cid: ALICE_CID, command: 'remove-member' },
  ]);
  assert.deepEqual(await packet.runtimeCommands.removeMember({
    ...baseRequest, expected_membership_epoch: roomBefore.membership_epoch - 1,
  }, aliceContext), {
    ok: false,
    error: 'stale_membership_epoch',
    membership_epoch: roomBefore.membership_epoch,
  });
  await f.service.revokeRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'remove-member',
  });
  assert.deepEqual(await f.service.revokeRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'remove-member',
  }), [{ caller_cid: ALICE_CID, command: 'list-members' }], 'revoke is idempotent');
  assert.deepEqual(await packet.runtimeCommands.removeMember(baseRequest, aliceContext), {
    ok: false, error: 'unauthorized',
  }, 'revoke takes effect before later handler admission');
  await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'remove-member',
  });
  const restartedService = new RoomService(f.store, f.registry);
  assert.deepEqual(await restartedService.runtimeCommandGrants(ROOM_ID), [
    { caller_cid: ALICE_CID, command: 'list-members' },
    { caller_cid: ALICE_CID, command: 'remove-member' },
  ], 'grants survive service restart');
  assert.deepEqual(await packet.runtimeCommands.removeMember(baseRequest, aliceContext), {
    ok: false, error: 'cannot_remove_self',
  });
  assert.equal(membershipRecords(await f.store.read(ROOM_ID)).intents.length, 0);
  assert.deepEqual(packet.removeContactCalls ?? [], []);
  const afterSelfRefusal = await f.service.showRoom(ROOM_ID);
  assert.equal(afterSelfRefusal.membership_epoch, roomBefore.membership_epoch);
  assert.equal(afterSelfRefusal.seats.find((seat) =>
    seat.participant_id === alice.participant_id).state, 'active');

  const removeRequest = {
    ...baseRequest,
    participant_id: bob.participant_id,
  };
  await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: BOB_CID, command: 'list-members',
  });
  const removed = await packet.runtimeCommands.removeMember(removeRequest, aliceContext);
  assert.deepEqual(removed, {
    ok: true,
    participant_id: bob.participant_id,
    membership_epoch: roomBefore.membership_epoch + 1,
    removed: true,
  });
  const firstRecords = await f.store.read(ROOM_ID);
  const firstMembership = membershipRecords(firstRecords);
  assert.equal(firstMembership.intents.length, 0);
  assert.equal(firstMembership.results.length, 0);
  assert.deepEqual(packet.removeContactCalls, [BOB_CID]);
  assert.equal((await f.service.runtimeCommandGrants(ROOM_ID))
    .some((grant) => grant.caller_cid === BOB_CID), false, 'removed callers lose every grant');

  assert.deepEqual(await packet.runtimeCommands.removeMember(removeRequest, {
    ...aliceContext, request_wire_id: 'wire-remove-alice-retry',
  }), removed);
  assert.deepEqual(await packet.runtimeCommands.removeMember({
    ...removeRequest, idempotency_key: 'legacy-key',
  }, { ...aliceContext, request_wire_id: 'wire-remove-legacy-key' }), {
    ok: false, error: 'invalid_request',
  });
  await f.service.revokeRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'remove-member',
  });
  assert.deepEqual(await packet.runtimeCommands.removeMember(removeRequest, {
    ...aliceContext, request_wire_id: 'wire-remove-after-revoke',
  }), { ok: false, error: 'unauthorized' }, 'revocation blocks a state-based retry');
  const settledMembership = membershipRecords(await f.store.read(ROOM_ID));
  assert.equal(settledMembership.intents.length, 0);
  assert.equal(settledMembership.results.length, 0);
  assert.deepEqual(packet.removeContactCalls, [BOB_CID]);
  assert.equal((await f.service.showRoom(ROOM_ID)).membership_epoch, roomBefore.membership_epoch + 1);
});

test('role command policy follows authenticated invite membership without trusting the role label or display name', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  assert.deepEqual(await f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Configurable owner role', commands: ['remove-member', 'list-members'],
  }), [{ role: 'Configurable owner role', commands: ['list-members', 'remove-member'] }]);
  const configured = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'Configurable owner role', min_accepts: 1,
  });
  await admit(f, configured.invite, ALICE_CID, 'Ordinary-looking display name');
  const packet = f.registry.get(ROOM_ID);
  const context = {
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('alice'),
    sender_name: 'forged display Owner',
    request_wire_id: 'wire-role-policy',
  };
  const listed = await packet.runtimeCommands.listMembers({}, context);
  assert.equal(listed.ok, true);

  assert.deepEqual(await packet.runtimeCommands.listMembers({}, {
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider'), sender_name: 'Configurable owner role', request_wire_id: 'wire-forged-role',
  }), { ok: false, error: 'unauthorized' }, 'message metadata cannot forge stored membership');

  await f.service.grantRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'list-members',
  });
  await f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Configurable owner role', commands: [],
  });
  assert.equal((await packet.runtimeCommands.listMembers({}, context)).ok, true,
    'removing role policy preserves an overlapping explicit per-CID grant');
  assert.deepEqual(await packet.runtimeCommands.removeMember({
    participant_id: (await f.service.showRoom(ROOM_ID)).seats[0].participant_id,
    expected_membership_epoch: (await f.service.showRoom(ROOM_ID)).membership_epoch,
    confirm: true,
  }, context), { ok: false, error: 'unauthorized' }, 'role policy commands are removed exactly');
  await f.service.revokeRuntimeCommand(ROOM_ID, {
    caller_cid: ALICE_CID, command: 'list-members',
  });
  assert.deepEqual(await packet.runtimeCommands.listMembers({}, context), {
    ok: false, error: 'unauthorized',
  });
});

test('an unconfigured Owner-looking role and display label receive no command authority', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const invite = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'Owner', min_accepts: 1,
  });
  await admit(f, invite.invite, ALICE_CID, 'Owner');
  assert.deepEqual(await f.registry.get(ROOM_ID).runtimeCommands.listMembers({}, {
    sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('alice'), sender_name: 'Owner', request_wire_id: 'wire-unconfigured-owner-label',
  }), { ok: false, error: 'unauthorized' });
});

test('external admission inherits durable role commands only after the exact authenticated contact activates', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  await f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Fleet configured owner', commands: ['list-members', 'remove-member'],
  });
  const secret = packInvite(Buffer.from('fleet owner public invite'));
  f.registry.get(ROOM_ID).addResult.address = ALICE_CID;
  const pending = await f.service.acceptExternalInvite(ROOM_ID, {
    role: 'Fleet configured owner', invite: secret, expected_cid: ALICE_CID,
  });
  const packet = f.registry.get(ROOM_ID);
  const context = { sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('alice'), sender_name: 'anything', request_wire_id: 'wire-pending' };
  assert.deepEqual(await packet.runtimeCommands.listMembers({}, context), {
    ok: false, error: 'room_unavailable',
  });
  packet.contacts = [{ name: 'Authenticated owner contact', address: ALICE_CID }];
  const active = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(active.seats.find((seat) => seat.participant_id === pending.participant_id).state, 'active');
  assert.equal((await packet.runtimeCommands.listMembers({}, context)).ok, true);

  const restarted = new RoomService(f.store, f.registry);
  await restarted.recoverRoom(ROOM_ID);
  assert.equal((await packet.runtimeCommands.listMembers({}, {
    ...context, request_wire_id: 'wire-after-restart',
  })).ok, true, 'role policy survives restart reconciliation');

  await restarted.removeParticipant(ROOM_ID, { participant: pending.participant_id, notify: false });
  assert.deepEqual(await packet.runtimeCommands.listMembers({}, {
    ...context, request_wire_id: 'wire-removed-owner',
  }), { ok: false, error: 'unauthorized' }, 'a stale former seat cannot inherit its old role policy');
});

test('role command policy persistence is atomic, actionable, and retryable', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  let fail = true;
  f.store.beforeSave = (room) => {
    if (fail && room.role_command_grants.length > 0) {
      fail = false;
      throw new Error('role command persistence unavailable');
    }
  };
  await assert.rejects(f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Fleet owner', commands: ['list-members', 'remove-member'],
  }), /role command persistence unavailable/);
  assert.deepEqual((await f.service.showRoom(ROOM_ID)).role_command_grants, []);
  assert.deepEqual(await f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Fleet owner', commands: ['list-members', 'remove-member'],
  }), [{ role: 'Fleet owner', commands: ['list-members', 'remove-member'] }]);
  assert.deepEqual(await f.service.setRuntimeRoleCommands(ROOM_ID, {
    role: 'Fleet owner', commands: ['remove-member', 'list-members'],
  }), [{ role: 'Fleet owner', commands: ['list-members', 'remove-member'] }], 'retry converges');
});

test('quiet_membership and notify:false suppress the announcement without a removal journal', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.', quiet_membership: true });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  let { intents, results, notices } = membershipRecords(await f.store.read(ROOM_ID));
  assert.equal(intents.length, 0);
  assert.equal(results.length, 0);
  assert.equal(notices.length, 0);

  const g = evolutionFixture();
  await g.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite: inviteG } = await g.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(g, inviteG, fixtureAddress('alice'), 'Alice');
  await admit(g, inviteG, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  await g.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice'), notify: false });
  ({ intents, results, notices } = membershipRecords(await g.store.read(ROOM_ID)));
  assert.equal(intents.length, 0);
  assert.equal(results.length, 0);
  assert.equal(notices.length, 0);
});

test('anonymous participant removal and addition stay independent', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.', anonymous: true });
  await f.service.setRoleBriefing(ROOM_ID, { role: 'Developer', text: 'Build.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'Developer', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  const before = await f.service.showRoom(ROOM_ID);
  const aliceSeat = before.seats.find((seat) => seat.identity === fixtureAddress('alice'));
  assert.equal(aliceSeat.alias, 'Developer #1');
  await f.service.revokeInvite(ROOM_ID, invite.invite_id);
  await f.service.removeParticipant(ROOM_ID, { participant: aliceSeat.participant_id });
  assert.equal(membershipRecords(await f.store.read(ROOM_ID)).notices.length, 1);

  const added = await f.service.createInvite(ROOM_ID, {
    mode: 'one_time', role: 'Developer', min_accepts: 1,
  });
  assert.equal(added.invite.role, 'Developer');
  assert.equal(typeof added.blob, 'string');
  await admit(f, added.invite, fixtureAddress('carol'), 'Carol', '2026-08-02T10:40:00.000Z');
  const after = await f.service.showRoom(ROOM_ID);
  const carolSeat = after.seats.find((seat) => seat.identity === fixtureAddress('carol'));
  assert.equal(carolSeat.alias, 'Developer #3', 'a separately added participant receives a new ordinal');
  assert.equal(Object.hasOwn(carolSeat, 'replaces_seat'), false);
  assert.notEqual(carolSeat.participant_id, aliceSeat.participant_id);
  assert.equal(after.membership_epoch > before.membership_epoch, true);

  // the successor got the current common + role briefings, addressed only to it
  const records = await f.store.read(ROOM_ID);
  const carolBriefings = records.filter((record) => record.kind === 'message'
    && record.recipient_identities.includes(fixtureAddress('carol')));
  assert.deepEqual(carolBriefings.map((message) => message.category).sort(), ['briefing', 'role_briefing']);
  for (const briefing of carolBriefings) {
    assert.deepEqual(briefing.recipient_identities, [fixtureAddress('carol')]);
  }
});

test('a membership-notice failure cannot fail removal or block later messages', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'builder', min_accepts: 1,
  });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  f.store.beforeAppend = (draft) => {
    if (draft.kind === 'message' && draft.category === 'membership') {
      throw new Error('membership notice unavailable');
    }
  };

  const receipt = await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  assert.equal(receipt.status, 'queued');
  assert.equal((await f.service.showRoom(ROOM_ID)).seats.find((seat) =>
    seat.identity === fixtureAddress('alice')).state, 'removed');
  assert.deepEqual(membershipRecords(await f.store.read(ROOM_ID)), {
    intents: [], results: [], notices: [],
  });

  f.store.beforeAppend = undefined;
  await f.service.postMessage(ROOM_ID, { text: 'Room remains usable.' });
  const chat = (await f.store.read(ROOM_ID)).find((record) =>
    record.kind === 'message' && record.text === 'Room remains usable.');
  assert.deepEqual(chat.recipient_identities, [fixtureAddress('bob')]);
});

test('legacy unresolved membership intents are inert during reconcile and messaging', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'builder', min_accepts: 1,
  });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  const records = f.store.records.get(ROOM_ID);
  const seq = records.length + 1;
  records.push({
    version: 1,
    room_id: ROOM_ID,
    seq,
    record_id: `${ROOM_ID}:${seq}`,
    at: '2026-08-02T10:40:00.000Z',
    kind: 'membership_intent',
    action: 'remove',
    participant_id: '01jz6y7n8p9q0r1s2t3v4w5x75',
    recipient_identity: fixtureAddress('ghost'),
    role: 'builder',
    epoch: 999,
    notify: true,
  });

  const reconciled = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(reconciled.state, 'active');
  assert.equal(reconciled.membership_epoch < 999, true);
  await f.service.postMessage(ROOM_ID, { text: 'Legacy intent cannot block me.' });
  const history = await f.store.read(ROOM_ID);
  assert.equal(history.filter((record) => record.kind === 'membership_intent').length, 1);
  assert.equal(history.filter((record) => record.kind === 'membership_result').length, 0);
  assert.equal(history.some((record) =>
    record.kind === 'message' && record.text === 'Legacy intent cannot block me.'), true);
});

test('a lost metadata save leaves no removal intent and a retry converges from contact state', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  const packet = f.registry.get(ROOM_ID);
  const originalRemove = packet.removeContact.bind(packet);
  packet.removeContact = async (contact) => {
    if (!packet.contacts.some((candidate) => candidate.address === contact)) {
      packet.removeContactCalls = [...(packet.removeContactCalls ?? []), contact];
      throw new ContactAlreadyAbsentError(contact, new Error('exact SDK contact miss'));
    }
    return originalRemove(contact);
  };
  const epochBefore = (await f.service.showRoom(ROOM_ID)).membership_epoch;

  // The daemon removes the contact, then the local metadata save is lost.
  let armed = true;
  f.store.beforeSave = (room) => {
    if (armed && room.seats.some((seat) => seat.state === 'removed')) {
      armed = false;
      throw new Error('lost metadata save after contact removal');
    }
  };
  await assert.rejects(
    f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') }),
    /lost metadata save after contact removal/,
  );
  f.store.beforeSave = undefined;
  assert.equal((await f.service.showRoom(ROOM_ID)).seats.find((seat) => seat.identity === fixtureAddress('alice')).state, 'active');
  assert.equal(packet.contacts.some((contact) => contact.address === fixtureAddress('alice')), false);
  assert.deepEqual(membershipRecords(await f.store.read(ROOM_ID)), {
    intents: [], results: [], notices: [],
  });

  // Reconciliation now repairs the lost save from authoritative absence.
  await f.service.reconcileRoom(ROOM_ID);
  assert.equal((await f.service.showRoom(ROOM_ID)).seats.find((seat) => seat.identity === fixtureAddress('alice')).state, 'removed');

  // The same explicit remove observes the absent contact and finishes locally.
  const receipt = await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  assert.equal(receipt.status, 'already_absent');
  const room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.seats.find((seat) => seat.identity === fixtureAddress('alice')).state, 'removed');
  assert.equal(room.membership_epoch, epochBefore + 1);
  assert.deepEqual(packet.removeContactCalls, [fixtureAddress('alice')]);
  const settled = membershipRecords(await f.store.read(ROOM_ID));
  assert.equal(settled.intents.length, 0);
  assert.equal(settled.results.length, 0);
});

test('direct removal accepts only an exact-target SDK contact miss as completion', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'builder', min_accepts: 1,
  });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  const packet = f.registry.get(ROOM_ID);
  packet.removeContact = async (contact) => {
    packet.removeContactCalls = [...(packet.removeContactCalls ?? []), contact];
    throw new ContactAlreadyAbsentError(contact, new Error('exact SDK contact miss'));
  };
  const receipt = await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });
  assert.deepEqual({ status: receipt.status, notified: receipt.notified }, {
    status: 'already_absent', notified: false,
  });
  assert.equal((await f.service.showRoom(ROOM_ID)).seats.find((seat) =>
    seat.identity === fixtureAddress('alice')).state, 'removed');
  assert.deepEqual(membershipRecords(await f.store.read(ROOM_ID)).intents, []);
  assert.deepEqual(membershipRecords(await f.store.read(ROOM_ID)).results, []);
  assert.deepEqual(packet.removeContactCalls, [fixtureAddress('alice')]);

  const unrelated = evolutionFixture();
  await unrelated.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite: unrelatedInvite } = await unrelated.service.createInvite(ROOM_ID, {
    mode: 'public', role: 'builder', min_accepts: 1,
  });
  await admit(unrelated, unrelatedInvite, fixtureAddress('alice'), 'Alice');
  const unrelatedPacket = unrelated.registry.get(ROOM_ID);
  unrelatedPacket.removeContact = async () => {
    throw new ContactAlreadyAbsentError(fixtureAddress('someone-else'), new Error('different SDK contact miss'));
  };
  await assert.rejects(
    unrelated.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') }),
    new RegExp(agentId('someone-else')),
  );
  assert.equal((await unrelated.service.showRoom(ROOM_ID)).seats.find((seat) =>
    seat.identity === fixtureAddress('alice')).state, 'active');
  assert.deepEqual(membershipRecords(await unrelated.store.read(ROOM_ID)).intents, []);
  assert.deepEqual(membershipRecords(await unrelated.store.read(ROOM_ID)).results, []);
});

test('a removed cid re-admits only through an invite minted after its removal', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite: original } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, original, fixtureAddress('alice'), 'Alice');
  await admit(f, original, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');
  await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });

  // the pre-removal public invite cannot silently re-admit the removed cid
  const packet = f.registry.get(ROOM_ID);
  packet.contacts.push({ name: 'Alice returns', address: fixtureAddress('alice') });
  await f.service.reconcileRoom(ROOM_ID);
  let seats = (await f.service.showRoom(ROOM_ID)).seats.filter((seat) => seat.identity === fixtureAddress('alice'));
  assert.equal(seats.length, 1);
  assert.equal(seats[0].state, 'removed');

  // a deliberate fresh invite admits it with a fresh seat
  await f.service.revokeInvite(ROOM_ID, original.invite_id);
  const { invite: fresh } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await f.service.reconcileRoom(ROOM_ID);
  seats = (await f.service.showRoom(ROOM_ID)).seats.filter((seat) => seat.identity === fixtureAddress('alice'));
  assert.equal(seats.length, 2);
  assert.deepEqual(seats.map((seat) => seat.state).sort(), ['active', 'removed']);
  assert.notEqual(seats[0].participant_id, seats[1].participant_id);
});

test('an operator may explicitly re-admit a removed CID by accepting that peer exact new invite', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  const cid = fixtureAddress('external', 'AB'.repeat(32));
  await admit(f, invite, cid, 'Alice');
  const removed = (await f.service.showRoom(ROOM_ID)).seats[0];
  await f.service.removeParticipant(ROOM_ID, { participant: removed.participant_id });

  const packet = f.registry.get(ROOM_ID);
  packet.addResult = {
    invite_id: 'external-readmission', address: cid, inviter_name: 'Alice returns', pending_name: '',
  };
  const pending = await f.service.acceptExternalInvite(ROOM_ID, {
    role: 'reviewer', invite: packInvite(Buffer.from('fresh operator-approved peer invite')),
  });
  packet.contacts = [{ name: 'Alice returns', address: cid }];

  const room = await f.service.reconcileRoom(ROOM_ID);
  const seats = room.seats.filter((seat) => seat.identity === cid);
  assert.deepEqual(seats.map((seat) => seat.state), ['removed', 'active']);
  assert.equal(seats[1].participant_id, pending.participant_id);
  assert.equal(seats[1].role, 'reviewer');
  assert.equal(seats[1].invite_id, 'external-readmission');
});

// ---- REST role authorship ---------------------------------------------------

/** An active room with one `builder` seat, ready for role-authored posts. */
async function seatedRoom(f) {
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  return invite;
}

function chatOf(records) {
  return records.filter((record) => record.kind === 'message' && record.category === 'chat');
}

test('a registered REST role authors under the room CID with the role as its display name', async () => {
  const f = evolutionFixture();
  await seatedRoom(f);
  const registered = await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  assert.deepEqual(registered.rest_roles, ['Reviewer']);

  const appended = await f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Reviewed the diff.' });
  assert.equal(appended.kind, 'message');
  assert.equal(appended.category, 'chat');
  assert.equal(appended.text, 'Reviewed the diff.');
  assert.deepEqual(appended.author, {
    identity: fixtureAddress(registered.identity_name, '1'.repeat(64)), display_name: 'Reviewer', role: 'Reviewer',
  });
  assert.equal(appended.author_alias, undefined);
  assert.deepEqual(appended.recipient_identities, [fixtureAddress('alice')]);
  assert(typeof appended.seq === 'number' && appended.seq > 0);
  assert.equal(typeof appended.record_id, 'string');
  assert.deepEqual(intentsFor(await f.store.read(ROOM_ID), appended.message_id), [fixtureAddress('alice')]);

  // room.show lists the registry, so no dedicated list method is needed.
  assert.deepEqual((await f.service.showRoom(ROOM_ID)).rest_roles, ['Reviewer']);
});

test('an unregistered REST role is refused by name and appends nothing', async () => {
  const f = evolutionFixture();
  await seatedRoom(f);
  const before = await f.store.read(ROOM_ID);

  await assert.rejects(
    f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Not allowed.' }),
    /Reviewer/,
  );
  assert.deepEqual(await f.store.read(ROOM_ID), before);

  // exact byte equality, as role_briefings and seat roles already compare
  await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  await assert.rejects(f.service.postAsRole(ROOM_ID, { role: 'reviewer', text: 'Case differs.' }), /reviewer/);

  // strict params: no caller-supplied authorship field of any spelling
  for (const forged of [
    { role: 'Reviewer', text: 'x', identity: fixtureAddress('forged') },
    { role: 'Reviewer', text: 'x', display_name: 'Alice' },
    { role: 'Reviewer', text: 'x', author: { identity: fixtureAddress('forged') } },
  ]) {
    await assert.rejects(f.service.postAsRole(ROOM_ID, forged), /unrecognized|invalid/i);
  }
  assert.equal(chatOf(await f.store.read(ROOM_ID)).length, 0);
});

test('REST role registration reserves "room" and is idempotent in both directions', async () => {
  const f = evolutionFixture();
  await seatedRoom(f);

  // "room" is the room's own voice; author.role === 'room' is load-bearing in the console.
  await assert.rejects(f.service.addRestRole(ROOM_ID, { role: 'room' }), /reserved/i);
  assert.deepEqual((await f.service.showRoom(ROOM_ID)).rest_roles, []);

  const first = await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  const again = await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  assert.deepEqual(again.rest_roles, ['Reviewer']);
  assert.deepEqual(again, first);

  const removed = await f.service.removeRestRole(ROOM_ID, { role: 'Reviewer' });
  assert.deepEqual(removed.rest_roles, []);
  assert.deepEqual(await f.service.removeRestRole(ROOM_ID, { role: 'Reviewer' }), removed);
  // removing a name that was never registered is equally a no-op
  assert.deepEqual((await f.service.removeRestRole(ROOM_ID, { role: 'Absent' })).rest_roles, []);

  // closed rooms refuse both sides of the lifecycle
  f.store.rooms.get(ROOM_ID).state = 'closed';
  f.store.rooms.get(ROOM_ID).closed_at = '2026-08-02T11:00:00.000Z';
  await assert.rejects(f.service.addRestRole(ROOM_ID, { role: 'Reviewer' }), /closing|closed/i);
  await assert.rejects(f.service.removeRestRole(ROOM_ID, { role: 'Reviewer' }), /closing|closed/i);
});

test('a role held by an active seat may also be REST-addressable, and the two authors differ', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await admit(f, invite, fixtureAddress('bob'), 'Bob', '2026-08-02T10:21:00.000Z');

  // registration does not consult seats: a role is a label, not a channel
  await f.service.addRestRole(ROOM_ID, { role: 'builder' });
  const posted = await f.service.postAsRole(ROOM_ID, { role: 'builder', text: 'From the script.' });
  await f.service.postMessage(ROOM_ID, { text: 'From the room.' });

  const chat = chatOf(await f.store.read(ROOM_ID));
  const roleAuthored = chat.find((record) => record.record_id === posted.record_id);
  const roomAuthored = chat.at(-1);
  assert.equal(roleAuthored.author.role, 'builder');
  assert.equal(roomAuthored.author.role, 'room');
  assert.equal(roleAuthored.author.identity, roomAuthored.author.identity);
  assert.notEqual(roleAuthored.author.display_name, roomAuthored.author.display_name);
  // both reach every active seat, exactly as postMessage does
  assert.deepEqual([...roleAuthored.recipient_identities].sort(), [fixtureAddress('alice'), fixtureAddress('bob')]);
});

test('removing a REST role leaves its posted messages byte-identical and refuses later posts', async () => {
  const f = evolutionFixture();
  await seatedRoom(f);
  await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  await f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Reviewed once.' });
  const before = JSON.stringify(await f.store.read(ROOM_ID));

  const removed = await f.service.removeRestRole(ROOM_ID, { role: 'Reviewer' });
  assert.deepEqual(removed.rest_roles, []);
  // no tombstone: there is no secret whose exposure window an auditor would reconstruct
  assert.equal(JSON.stringify(await f.store.read(ROOM_ID)), before);
  await assert.rejects(f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Again.' }), /Reviewer/);
  assert.equal(JSON.stringify(await f.store.read(ROOM_ID)), before);
});

test('room.say is refused unless the room is active, and accepts a room with no seats', async () => {
  const f = evolutionFixture();
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  // provisioning: registration is allowed, posting is not
  await f.service.addRestRole(ROOM_ID, { role: 'Reviewer' });
  await assert.rejects(f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Too early.' }), /not active/i);

  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, fixtureAddress('alice'), 'Alice');
  await f.service.removeParticipant(ROOM_ID, { participant: fixtureAddress('alice') });

  // An active room between participants accepts and archives, but relays to nobody.
  const orphan = await f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Nobody hears this.' });
  assert.deepEqual(orphan.recipient_identities, []);
  assert.deepEqual(intentsFor(await f.store.read(ROOM_ID), orphan.message_id), []);

  for (const state of ['closing', 'closed']) {
    f.store.rooms.get(ROOM_ID).state = state;
    if (state === 'closed') f.store.rooms.get(ROOM_ID).closed_at = '2026-08-02T11:00:00.000Z';
    await assert.rejects(f.service.postAsRole(ROOM_ID, { role: 'Reviewer', text: 'Too late.' }), /not active/i);
  }
});

async function sharedCommandFixture(options = {}) {
  const f = evolutionFixture(options);
  await f.service.createRoom({ goal: 'Ship', briefing: 'Common.' });
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, ALICE_CID, 'Alice');
  await admit(f, invite, BOB_CID, 'Bob');
  return f;
}

const sharedContext = Object.freeze({ sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('alice'), sender_name: 'Untrusted label', request_wire_id: 'request' });

function threadRoots(records) {
  return records.filter((record) => record.kind === 'message' && record.thread_root !== undefined);
}

function publicThreadRoot() {
  const thread_id = '01jz6y7n8p9q0r1s2t3v4w5xaa';
  return {
    at: '2026-09-10T10:11:12.000Z', message_id: thread_id,
    author: { identity: ALICE_CID, display_name: 'Alice', role: 'builder' },
    author_alias: { participant_id: '01jz6y7n8p9q0r1s2t3v4w5xab', alias: 'builder #1' },
    scope: { thread_id },
    thread_root: {
      schema_version: 1, thread_id, topic: 'Review',
      creator_participant_id: '01jz6y7n8p9q0r1s2t3v4w5xab',
      members: [
        { participant_id: '01jz6y7n8p9q0r1s2t3v4w5xab', identity: ALICE_CID },
        { participant_id: '01jz6y7n8p9q0r1s2t3v4w5xac', identity: BOB_CID },
      ],
      idempotency_key: 'private-key', fingerprint: 'a'.repeat(64),
    },
  };
}

test('publicThreadMetadata exposes participant IDs and the room-safe creator snapshot', async () => {
  const { publicThreadMetadata } = await import('../src/threads.ts');
  assert.equal(typeof publicThreadMetadata, 'function');
  const root = publicThreadRoot();
  const { message_id: thread_id } = root;
  const expected = {
    schema_version: 1, thread_id, topic: 'Review',
    creator: { identity: ALICE_CID, display_name: 'Alice', role: 'builder' },
    participant_ids: ['01jz6y7n8p9q0r1s2t3v4w5xab', '01jz6y7n8p9q0r1s2t3v4w5xac'],
    created_at: root.at,
  };
  const { author_alias: _anonymousAlias, ...namedRoot } = root;
  assert.deepEqual(publicThreadMetadata(namedRoot, { anonymous: false }), expected);
  assert.deepEqual(publicThreadMetadata(root, { anonymous: true }), {
    ...expected,
    creator: { identity: '01jz6y7n8p9q0r1s2t3v4w5xab', display_name: 'builder #1', role: 'builder' },
  });
  assert.equal(JSON.stringify(publicThreadMetadata(root, { anonymous: false })).includes(ALICE_CID), true);
  assert.equal(JSON.stringify(publicThreadMetadata(root, { anonymous: false })).includes(BOB_CID), false);
  assert.equal(JSON.stringify(publicThreadMetadata(root, { anonymous: false })).includes('private-key'), false);
});

test('publicThreadMetadata fails closed on absent, malformed, or mismatched anonymous aliases', async () => {
  const { publicThreadMetadata } = await import('../src/threads.ts');
  const root = publicThreadRoot();
  const corrupt = [
    { ...root, author_alias: undefined },
    { ...root, author_alias: { ...root.author_alias, participant_id: 'not-a-participant-id' } },
    { ...root, author_alias: { ...root.author_alias, participant_id: root.thread_root.members[1].participant_id } },
  ];
  for (const candidate of corrupt) {
    assert.throws(
      () => publicThreadMetadata(candidate, { anonymous: true }),
      (error) => error instanceof ThreadFailure
        && error.code === 'reply_target_unavailable'
        && error.message === 'reply_target_unavailable',
    );
  }
});

test('start_thread needs a grant and deduplicates normalized retries', async () => {
  const f = await sharedCommandFixture();
  const call = f.registry.get(ROOM_ID).runtimeCommands.startThread;
  assert.equal(typeof call, 'function');
  const seats = (await f.store.load(ROOM_ID)).seats.filter((seat) => seat.state === 'active');
  const args = { topic: ' Review ', participant_ids: seats.map((seat) => seat.participant_id), idempotency_key: 'request-1' };
  assert.deepEqual(await call(args, sharedContext), { ok: false, error: 'unauthorized' });
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
  const first = await call(args, sharedContext);
  assert.equal(first.ok, true);
  const second = await call(
    { ...args, participant_ids: [...args.participant_ids].reverse() },
    { ...sharedContext, request_wire_id: 'new-wire' },
  );
  assert.deepEqual(second, first);
  assert.deepEqual(await call({ ...args, topic: 'Different' }, sharedContext), {
    ok: false, error: 'idempotency_conflict',
  });
  const roots = threadRoots(await f.store.read(ROOM_ID));
  assert.equal(roots.length, 1);
  assert.equal(roots[0].source_wire_id, undefined);
  assert.equal(roots[0].text, 'Thread: Review');
  assert.equal(roots[0].thread_root.topic, 'Review');
  assert.deepEqual(
    roots[0].recipient_identities.slice().sort(),
    seats.map((seat) => seat.identity).sort(),
  );
});

test('start_thread binds authenticated context and supports explicit or inherited grants', async () => {
  for (const grant of ['explicit', 'role']) {
    const f = await sharedCommandFixture();
    const call = f.registry.get(ROOM_ID).runtimeCommands.startThread;
    const seats = (await f.store.load(ROOM_ID)).seats.filter((seat) => seat.state === 'active');
    const args = { topic: 'Bound room', participant_ids: [seats[0].participant_id], idempotency_key: `grant-${grant}` };
    if (grant === 'explicit') {
      await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
    } else {
      await f.service.setRuntimeRoleCommands(ROOM_ID, { role: seats[0].role, commands: ['start_thread'] });
    }
    assert.deepEqual(await call({ ...args, sender_name: 'Spoofed' }, sharedContext), {
      ok: false, error: 'invalid_request',
    });
    assert.deepEqual(await call({ ...args, room_id: '01jz6y7n8p9q0r1s2t3v4w5x7z' }, sharedContext), {
      ok: false, error: 'invalid_request',
    });
    const receipt = await call(args, { ...sharedContext, sender_name: 'Definitely not Alice' });
    assert.equal(receipt.ok, true);
    const [root] = threadRoots(await f.store.read(ROOM_ID));
    assert.equal(root.room_id, ROOM_ID);
    assert.deepEqual(root.author, { identity: ALICE_CID, display_name: 'Alice', role: seats[0].role });
  }
});

test('start_thread fails closed without appending work for unavailable callers and invalid selections', async () => {
  const cases = [
    ['creator excluded', (room) => [room.seats[1].participant_id], 'invalid_members'],
    ['duplicate member', (room) => [room.seats[0].participant_id, room.seats[0].participant_id], 'invalid_members'],
    ['unknown member', () => ['01jz6y7n8p9q0r1s2t3v4w5xff'], 'invalid_members'],
  ];
  for (const [label, selected, error] of cases) {
    const f = await sharedCommandFixture();
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
    const room = await f.store.load(ROOM_ID);
    const before = (await f.store.read(ROOM_ID)).length;
    const result = await f.registry.get(ROOM_ID).runtimeCommands.startThread({
      topic: 'Review', participant_ids: selected(room), idempotency_key: label.replaceAll(' ', '-'),
    }, sharedContext);
    assert.deepEqual(result, { ok: false, error }, label);
    assert.equal((await f.store.read(ROOM_ID)).length, before, label);
  }

  for (const state of ['inactive room', 'pending lifecycle', 'removed caller', 'removed selection']) {
    const f = await sharedCommandFixture();
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
    const room = await f.store.load(ROOM_ID);
    const alice = room.seats.find((seat) => seat.identity === ALICE_CID);
    const bob = room.seats.find((seat) => seat.identity === BOB_CID);
    let context = sharedContext;
    let ids = [alice.participant_id];
    let error = 'room_unavailable';
    if (state === 'inactive room') f.store.rooms.get(ROOM_ID).state = 'closing';
    if (state === 'pending lifecycle') {
      f.store.rooms.get(ROOM_ID).lifecycle_request = {
        request_id: 'wire-close', command: 'room.close', caller_cid: ALICE_CID,
        accepted_at: '2026-08-02T10:11:12.000Z', state: 'pending',
      };
    }
    if (state === 'removed caller') {
      await f.service.removeParticipant(ROOM_ID, { participant: ALICE_CID, notify: false });
      error = 'unauthorized';
    }
    if (state === 'removed selection') {
      await f.service.removeParticipant(ROOM_ID, { participant: BOB_CID, notify: false });
      ids = [alice.participant_id, bob.participant_id];
      error = 'invalid_members';
    }
    const before = (await f.store.read(ROOM_ID)).length;
    assert.deepEqual(await f.registry.get(ROOM_ID).runtimeCommands.startThread({
      topic: 'Review', participant_ids: ids, idempotency_key: state.replaceAll(' ', '-'),
    }, context), { ok: false, error }, state);
    assert.equal((await f.store.read(ROOM_ID)).length, before, state);
  }
});

test('start_thread keeps the original audience on retries and rejects a new creator incarnation', async () => {
  const f = await sharedCommandFixture();
  await f.service.setRuntimeRoleCommands(ROOM_ID, { role: 'builder', commands: ['start_thread'] });
  const call = f.registry.get(ROOM_ID).runtimeCommands.startThread;
  const seats = (await f.store.load(ROOM_ID)).seats.filter((seat) => seat.state === 'active');
  const args = { topic: 'Stable', participant_ids: seats.map((seat) => seat.participant_id), idempotency_key: 'stable-key' };
  const first = await call(args, sharedContext);
  await f.service.removeParticipant(ROOM_ID, { participant: BOB_CID, notify: false });
  assert.deepEqual(await call(args, { ...sharedContext, request_wire_id: 'retry-after-leave' }), first);
  const [root] = threadRoots(await f.store.read(ROOM_ID));
  assert.deepEqual(
    root.thread_root.members,
    seats.map(({ participant_id, identity }) => ({ participant_id, identity }))
      .sort((left, right) => left.participant_id.localeCompare(right.participant_id)),
  );

  await f.service.removeParticipant(ROOM_ID, { participant: ALICE_CID, notify: false });
  const [liveInvite] = (await f.service.showRoom(ROOM_ID)).invites.filter((candidate) => candidate.state === 'live');
  await f.service.revokeInvite(ROOM_ID, liveInvite.invite_id);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, ALICE_CID, 'Alice again');
  assert.deepEqual(await call(args, { ...sharedContext, request_wire_id: 'reused-cid' }), {
    ok: false, error: 'unauthorized',
  });
  assert.equal(threadRoots(await f.store.read(ROOM_ID)).length, 1);
});

test('start_thread serializes concurrent retries and conflicting uses of one key', async () => {
  const f = await sharedCommandFixture();
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
  const call = f.registry.get(ROOM_ID).runtimeCommands.startThread;
  const [alice] = (await f.store.load(ROOM_ID)).seats.filter((seat) => seat.identity === ALICE_CID);
  const args = { topic: 'Concurrent', participant_ids: [alice.participant_id], idempotency_key: 'parallel-key' };
  const same = await Promise.all(Array.from({ length: 8 }, (_, index) => call(args, {
    ...sharedContext, request_wire_id: `same-${index}`,
  })));
  assert.equal(new Set(same.map((result) => JSON.stringify(result))).size, 1);
  assert.equal(threadRoots(await f.store.read(ROOM_ID)).length, 1);

  const conflict = await Promise.all([
    call({ ...args, topic: 'First', idempotency_key: 'conflict-key' }, { ...sharedContext, request_wire_id: 'first' }),
    call({ ...args, topic: 'Second', idempotency_key: 'conflict-key' }, { ...sharedContext, request_wire_id: 'second' }),
  ]);
  assert.deepEqual(conflict.map((result) => result.ok).sort(), [false, true]);
  assert.equal(conflict.find((result) => !result.ok).error, 'idempotency_conflict');
  assert.equal(threadRoots(await f.store.read(ROOM_ID)).length, 2);
});

test('start_thread resumes pending relay work only after releasing the command mutex', async () => {
  const f = await sharedCommandFixture();
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
  const original = f.service.intake.resumePending.bind(f.service.intake);
  let ownershipAtResume = 'not called';
  f.service.intake.resumePending = async (roomId) => {
    ownershipAtResume = f.store.ownership.getStore();
    return original(roomId);
  };
  const [alice] = (await f.store.load(ROOM_ID)).seats.filter((seat) => seat.identity === ALICE_CID);
  const result = await f.registry.get(ROOM_ID).runtimeCommands.startThread({
    topic: 'Resume safely', participant_ids: [alice.participant_id], idempotency_key: 'resume-outside',
  }, sharedContext);
  assert.equal(result.ok, true);
  assert.equal(ownershipAtResume, undefined);
});

test('start_thread rejects a projected public root envelope above 262144 UTF-8 bytes', async () => {
  const f = await sharedCommandFixture();
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'start_thread' });
  const room = f.store.rooms.get(ROOM_ID);
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  const participantId = (value) => {
    let encoded = '';
    for (let current = value; encoded.length < 25; current = Math.floor(current / 32)) {
      encoded = alphabet[current % 32] + encoded;
    }
    return `0${encoded}`;
  };
  const extra = Array.from({ length: 10_000 }, (_, index) => ({
    participant_id: participantId(index + 100),
    identity: index.toString(16).padStart(64, '0').toUpperCase(),
    display_name: `Member ${index}`,
    role: 'builder', invite_id: 'core-invite-1', accepted_at: room.activated_at,
    state: 'active',
  }));
  room.seats.push(...extra);
  const selected = [room.seats.find((seat) => seat.identity === ALICE_CID), ...extra];
  const before = (await f.store.read(ROOM_ID)).length;
  assert.deepEqual(await f.registry.get(ROOM_ID).runtimeCommands.startThread({
    topic: 'Large audience',
    participant_ids: selected.map((seat) => seat.participant_id),
    idempotency_key: 'large-audience',
  }, sharedContext), { ok: false, error: 'invalid_request' });
  assert.equal((await f.store.read(ROOM_ID)).length, before);
});

test('every shared command refuses ungranted, spoofed, cross-room and removed callers', async () => {
  const { SHARED_ROOM_COMMANDS } = await import('../src/command-names.ts');
  const f = await sharedCommandFixture();
  const call = f.registry.get(ROOM_ID).runtimeCommands.sharedCommand;
  for (const name of SHARED_ROOM_COMMANDS) {
    assert.deepEqual(await call(name, {}, sharedContext), { ok: false, error: 'unauthorized' }, name);
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: name });
    assert.deepEqual(await call(name, { room_id: ROOM_ID }, sharedContext), { ok: false, error: 'invalid_request' }, name);
    assert.deepEqual(await call(name, {}, { ...sharedContext, sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider') }), { ok: false, error: 'unauthorized' }, name);
  }
  await f.service.removeParticipant(ROOM_ID, { participant: ALICE_CID });
  for (const name of SHARED_ROOM_COMMANDS) {
    assert.deepEqual(await call(name, {}, sharedContext), { ok: false, error: 'unauthorized' }, name);
  }
});

test('shared commands preserve management effects with deliberate participant result projections', async () => {
  const { SHARED_ROOM_COMMANDS } = await import('../src/command-names.ts');
  const { createServiceRoutes, createPrivateServiceRoutes, classifyServiceError } = await import('../src/command-routes.ts');
  const f = await sharedCommandFixture();
  const g = await sharedCommandFixture();
  // Participant IDs use random ULIDs; align the independent fixture's stable IDs.
  const before = await f.store.load(ROOM_ID);
  const other = await g.store.load(ROOM_ID);
  other.seats.forEach((seat, index) => { seat.participant_id = before.seats[index].participant_id; });
  await g.store.save(other);
  for (const fixture of [f, g]) {
    for (const name of SHARED_ROOM_COMMANDS) await fixture.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: name });
  }
  const cases = [
    ['room.settings', { goal: 'Revised', briefing: 'Updated common.' }],
    ['room.briefing.role.set', { role: 'builder', text: 'Build carefully.' }],
    ['room.briefing.role.delete', { role: 'builder' }],
    ['room.invite', { mode: 'one_time', role: 'reviewer', min_accepts: 1 }],
    ['room.revoke', { invite_id: 'core-invite-2' }],
    ['room.recover', {}],
    ['room.accept', { role: 'reviewer', invite: 'invalid-invite' }],
    ['room.rebind', {}],
    ['room.recover.confirm', { recovery_of: 'missing', invite_id: 'missing' }],
    ['room.show', {}],
    ['room.participants', {}],
    ['room.command.grants', {}],
    ['room.command.role.grants', {}],
    ['room.command.role.set', { role: 'builder', commands: ['room.history'] }],
    ['room.command.grant', { caller_cid: BOB_CID, command: 'room.show' }],
    ['room.command.revoke', { caller_cid: BOB_CID, command: 'room.show' }],
    ['room.history', { limit: 1, view: 'participant' }],
    ['room.message', { text: 'A room post.' }],
    ['room.role.rest.add', { role: 'Reporter' }],
    ['room.say', { role: 'Reporter', text: 'A role post.' }],
    ['room.role.rest.remove', { role: 'Reporter' }],
    ['room.participant.remove', { participant: BOB_CID }],
    ['room.settings', { unknown: true }],
    ['room.say', { role: 'Reporter', text: 'Removed role refuses.' }],
  ];
  assert.deepEqual(new Set(cases.map(([name]) => name)), new Set(SHARED_ROOM_COMMANDS.filter((name) => name !== 'room.close' && name !== 'room.delete')));
  const routes = { ...createServiceRoutes(f.service), ...createPrivateServiceRoutes(f.service) };
  const call = g.registry.get(ROOM_ID).runtimeCommands.sharedCommand;
  for (const [name, input] of cases) {
    let expected;
    try { expected = { ok: true, result: await routes[name].run({ ...input, room_id: ROOM_ID }) }; }
    catch (error) { expected = { ok: false, error: classifyServiceError(error) }; }
    if (expected.ok && name === 'room.show') {
      const { room_id, room_name, state, mission, anonymous, quiet_membership, membership_epoch } = expected.result;
      expected.result = { room_id, room_name, state, mission, anonymous, quiet_membership, membership_epoch };
    } else if (expected.ok && name === 'room.participants') {
      expected.result = expected.result.map(({ participant_id, role, state }) => ({ participant_id, role, state }));
    } else if (expected.ok && name === 'room.history') {
      expected.result = expected.result.map((row, index) => ({ ...row, seq: index + 1,
        record_id: `${ROOM_ID}:participant:${before.seats.find(seat => seat.identity === ALICE_CID).participant_id}:${index + 1}` }));
    } else if (expected.ok && (name === 'room.message' || name === 'room.say')) {
      expected.result = { message_id: expected.result.message_id, accepted: true };
    }
    const actual = await call(name, input, sharedContext);
    assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)), name);
    assert.deepEqual(await g.store.load(ROOM_ID), await f.store.load(ROOM_ID), `${name} metadata`);
    assert.deepEqual(await g.store.read(ROOM_ID), await f.store.read(ROOM_ID), `${name} archive`);
  }
});

test('commands drained by intake enqueue posts without recursive command drain', { timeout: 3000 }, async () => {
  const f = await sharedCommandFixture();
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.message' });
  const packet = f.registry.get(ROOM_ID);
  let inside = false;
  let pending = true;
  let result;
  packet.drainRuntimeCommands = async () => {
    assert.equal(inside, false, 'SDK command callbacks must not recursively drain SDK getMessages');
    if (!pending) return;
    pending = false;
    inside = true;
    try { result = await packet.runtimeCommands.sharedCommand('room.message', { text: 'Queued inside SDK command.' }, sharedContext); }
    finally { inside = false; }
  };
  await f.service.resumePending(ROOM_ID);
  assert.equal(result.ok, true);
  const records = await f.store.read(ROOM_ID);
  const post = records.find((row) => row.kind === 'message' && row.text === 'Queued inside SDK command.');
  assert(post);
  assert.equal(records.filter((row) => row.kind === 'relay_result' && row.message_id === post.message_id).length, 2);
});

test('shared recovery returns a receipt and confirms its exact lineage idempotently', async () => {
  const f = await sharedCommandFixture();
  for (const command of ['room.recover', 'room.recover.confirm']) {
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command });
  }
  const packet = f.registry.get(ROOM_ID);
  packet.invites = [];
  const recovered = await packet.runtimeCommands.sharedCommand('room.recover', {}, sharedContext);
  assert.equal(recovered.ok, true);
  const [receipt] = recovered.result;
  assert.equal(receipt.recovery_of, 'core-invite-1');
  assert.equal(receipt.invite.state, 'receipt_pending');
  const input = { recovery_of: receipt.recovery_of, invite_id: receipt.invite.invite_id };
  const confirmed = await packet.runtimeCommands.sharedCommand('room.recover.confirm', input, sharedContext);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.result.state, 'live');
  assert.equal(confirmed.result.recovery_confirmed, true);
  assert.deepEqual(await packet.runtimeCommands.sharedCommand('room.recover.confirm', input, sharedContext), confirmed);
  const room = await f.service.showRoom(ROOM_ID);
  assert.equal(room.invites.find((invite) => invite.invite_id === receipt.recovery_of).state, 'revoked');
  assert.equal(room.invites.find((invite) => invite.invite_id === receipt.invite.invite_id).state, 'live');
});


async function consumerFixture(t, local = false) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-consumer-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const definition = { name: 'consumer.orders', description: 'Read an order', handler: 'orders', input_schema: {
    type: 'object', additionalProperties: false, properties: { id: { type: 'integer' } }, required: ['id'],
  } };
  const definitions_file = path.join(root, 'definitions.json');
  const writeLocal = (commands) => fs.writeFileSync(definitions_file, JSON.stringify({ version: 1, rooms: [{ room_id: ROOM_ID, commands }] }), { mode: 0o600 });
  if (local) writeLocal([definition]);
  const config = { handlers: [{ id: 'orders', url: 'http://127.0.0.1:1/callback', token_file: path.join(root, 'token') }], timeout_ms: 100,
    ...(local ? { definitions_file } : {}) };
  const f = await sharedCommandFixture({ consumerCommands: config });
  return { ...f, definition, config, writeLocal, fs, root };
}

test('consumer registry persists definitions, denies default execution and clears grants on replacement/deletion', async (t) => {
  const f = await consumerFixture(t);
  const { service, definition } = f;
  await assert.rejects(service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: definition.name }), /not registered/);
  const registered = await service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition });
  assert.equal(registered.revision, 1);
  assert.equal(registered.published, true);
  const staleHandler = f.registry.get(ROOM_ID).runtimeCommands.consumerCommands[0].handler;
  assert.deepEqual(await staleHandler({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
  await service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: definition.name });
  await service.setRuntimeRoleCommands(ROOM_ID, { role: 'builder', commands: [definition.name] });
  assert.deepEqual(await staleHandler({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
  await assert.rejects(service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition }), /stale/);
  await service.registerConsumerCommand(ROOM_ID, { expected_revision: 1, definition: { ...definition, description: 'Changed' } });
  assert.deepEqual(await service.runtimeCommandGrants(ROOM_ID), []);
  assert.deepEqual(await service.runtimeRoleCommandGrants(ROOM_ID), []);
  assert.deepEqual(await staleHandler({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
  await service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: definition.name });
  await service.deleteConsumerCommand(ROOM_ID, { expected_revision: 2, name: definition.name });
  assert.deepEqual(await staleHandler({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
  assert.equal((await service.consumerDefinitions(ROOM_ID)).definitions.length, 0);
});

test('consumer catalog publication failure is committed but fail-closed and reload retries it', async (t) => {
  const f = await consumerFixture(t);
  const packet = f.registry.get(ROOM_ID);
  const original = packet.registerRuntimeCommands.bind(packet);
  packet.registerRuntimeCommands = async () => { throw new Error('SDK unavailable'); };
  const result = await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
  assert.equal(result.published, false);
  assert.equal(result.revision, 1);
  packet.registerRuntimeCommands = original;
  assert.equal((await f.service.reloadConsumerCommands(ROOM_ID)).published, true);
  assert.equal(packet.runtimeCommands.consumerCommands[0].name, f.definition.name);
});

test('local consumer reload validates before change, preserves unchanged grants and rejects REST collisions', async (t) => {
  const f = await consumerFixture(t, true);
  const initial = await f.service.consumerDefinitions(ROOM_ID);
  assert.equal(initial.definitions[0].source, 'local');
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: f.definition.name });
  await f.service.reloadConsumerCommands(ROOM_ID);
  assert.equal((await f.service.runtimeCommandGrants(ROOM_ID)).length, 1);
  await assert.rejects(f.service.registerConsumerCommand(ROOM_ID, { expected_revision: initial.revision, definition: f.definition }), /local/);
  f.writeLocal([{ ...f.definition, handler: 'unknown' }]);
  await assert.rejects(f.service.reloadConsumerCommands(ROOM_ID), /unknown/);
  assert.deepEqual(await f.service.consumerDefinitions(ROOM_ID), initial);
  f.writeLocal([]);
  const removed = await f.service.reloadConsumerCommands(ROOM_ID);
  assert.equal(removed.definitions.length, 0);
  assert.deepEqual(await f.service.runtimeCommandGrants(ROOM_ID), []);
});

test('consumer definitions and grants restore from disk and removed callers cannot execute', async (t) => {
  const f = await consumerFixture(t);
  const { CoworkStore } = await import('../src/storage.ts');
  const stateDir = `${f.root}/state`;
  const disk = new CoworkStore(stateDir);
  await disk.create(await f.store.load(ROOM_ID));
  const service = new RoomService(disk, f.registry, { consumerCommands: f.config });
  await service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
  await service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: f.definition.name });
  const restoredDisk = new CoworkStore(stateDir);
  const restoredRegistry = new FakeRegistry();
  const storedRoom = await restoredDisk.load(ROOM_ID);
  restoredRegistry.restoreResult = new FakePacket(storedRoom.identity_name, storedRoom.identity_cid);
  const restored = new RoomService(restoredDisk, restoredRegistry, { consumerCommands: f.config });
  await restored.recoverPacket(ROOM_ID);
  assert.deepEqual(await restored.consumerDefinitions(ROOM_ID), await service.consumerDefinitions(ROOM_ID));
  assert.deepEqual(await restored.runtimeCommandGrants(ROOM_ID), await service.runtimeCommandGrants(ROOM_ID));
  const call = restoredRegistry.get(ROOM_ID).runtimeCommands.consumerCommands[0].handler;
  assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
  const room = await restoredDisk.load(ROOM_ID);
  await restoredDisk.save({ ...room, command_grants: [], role_command_grants: [{ role: 'builder', commands: [f.definition.name] }], seats: room.seats.map((seat) => seat.identity === ALICE_CID
    ? { ...seat, state: 'removed', removed_at: '2026-08-02T12:00:00.000Z', removed_epoch: room.membership_epoch } : seat) });
  assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
});

test('a granted stale consumer handler refuses execution while a later catalog publication is pending', async (t) => {
  const f = await consumerFixture(t);
  await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: f.definition.name });
  const packet = f.registry.get(ROOM_ID);
  const call = packet.runtimeCommands.consumerCommands[0].handler;
  assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
  packet.registerRuntimeCommands = async () => { throw new Error('SDK down'); };
  const update = await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 1, definition: { ...f.definition, name: 'consumer.other' } });
  assert.equal(update.published, false);
  assert.equal((await f.service.runtimeCommandGrants(ROOM_ID)).length, 1, 'unchanged command keeps its grant');
  assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
});

test('ours room.accept preserves private-route validation and does not echo invitation material', async () => {
  const f = await sharedCommandFixture();
  const packet = f.registry.get(ROOM_ID);
  const call = packet.runtimeCommands.sharedCommand;
  const secret = packInvite(Buffer.from('isolated external invite payload'));
  const input = { role: 'reviewer', invite: secret, expected_cid: packet.addResult.address };
  assert.deepEqual(await call('room.accept', input, sharedContext), { ok: false, error: 'unauthorized' });
  assert.equal(packet.addCalls.length, 0);
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.accept' });
  assert.deepEqual(await call('room.accept', { ...input, expected_cid: fixtureAddress('external', 'CD'.repeat(32)) }, sharedContext), { ok: false, error: 'invalid_state' });
  assert.equal((await f.store.load(ROOM_ID)).seats.length, 2, 'mismatched CID produces no seat');
  const result = await call('room.accept', input, sharedContext);
  assert.equal(result.ok, true);
  assert.equal(result.result.state, 'pending');
  assert.equal(result.result.identity, packet.addResult.address);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(await f.store.load(ROOM_ID)).includes(secret), false);
});

test('ours room.rebind preserves CID and handles an independent command after rebind', async () => {
  const f = await sharedCommandFixture();
  const packet = f.registry.get(ROOM_ID);
  const before = await f.service.showRoom(ROOM_ID);
  let rebinds = 0;
  packet.rebind = async () => { rebinds++; return { name: packet.name, cid: packet.cid, status: 'rebound' }; };
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.rebind' });
  const call = packet.runtimeCommands.sharedCommand;
  const result = await call('room.rebind', {}, sharedContext);
  assert.equal(result.ok, true);
  assert.equal(result.result.identity_cid, before.identity_cid);
  assert.equal(rebinds, 1);
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.show' });
  assert.equal((await call('room.show', {}, sharedContext)).ok, true);
});


test('accepted lifecycle shutdown refuses a later consumer invocation before HTTP', async (t) => {
  const f = await consumerFixture(t);
  await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: f.definition.name });
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.close' });
  const handlers = f.registry.get(ROOM_ID).runtimeCommands;
  assert.equal((await handlers.sharedCommand('room.close', {}, sharedContext)).result.status, 'accepted');
  assert.deepEqual(await handlers.consumerCommands[0].handler({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
});

test('runtime history cannot escalate or select another viewer, and commands expose safe results', async () => {
 const f=await sharedCommandFixture();
 const call=f.registry.get(ROOM_ID).runtimeCommands.sharedCommand;
 for(const command of ['room.history','room.show','room.participants','room.message','room.say']) await f.service.grantRuntimeCommand(ROOM_ID,{caller_cid:ALICE_CID,command});
 for(const input of [{view:'operator'},{view:'host'},{view:'Participant'},{view:null},{viewerCid:BOB_CID},{viewer_cid:BOB_CID},{sender_cid:BOB_CID},{after:-1}]) assert.deepEqual(await call('room.history',input,sharedContext),{ok:false,error:'invalid_request'});
 for(const input of [{},{view:'participant'}]) {
  const out=await call('room.history',input,sharedContext); assert.equal(out.ok,true);
  for(const row of out.result) { assert.equal(row.kind,'message'); assert.equal(row.recipient_identities,undefined); assert.equal(row.source_wire_id,undefined); assert.match(row.record_id,/:participant:/); }
 }
 const show=await call('room.show',{},sharedContext);
 assert.deepEqual(Object.keys(show.result).sort(),['anonymous','membership_epoch','mission','quiet_membership','room_id','room_name','state']);
 const roster=await call('room.participants',{},sharedContext);
 roster.result.forEach(seat=>assert.deepEqual(Object.keys(seat).sort(),['participant_id','role','state']));
 await f.service.addRestRole(ROOM_ID,{role:'Reporter'});
 for(const [name,input] of [['room.message',{text:'Public post'}],['room.say',{role:'Reporter',text:'Role post'}]]) {
  const out=await call(name,input,sharedContext); assert.equal(out.ok,true);
  assert.deepEqual(Object.keys(out.result).sort(),['accepted','message_id']); assert.equal(out.result.accepted,true);
 }
});

test('participant history scans bounded raw pages before applying the visible cursor',async()=>{
 const f=await sharedCommandFixture();
 const original=await f.service.participantHistory(ROOM_ID,ALICE_CID,{});
 for(let i=0;i<70;i++) await f.store.append(ROOM_ID,{version:1,kind:'relay_result',room_id:ROOM_ID,at:TIMES[0],intent_record_id:`${ROOM_ID}:1`,message_id:MESSAGE_IDS[0],recipient_identity:BOB_CID,status:'send_failed'});
 await f.service.postMessage(ROOM_ID,{text:'After hidden activity'});
 const read=f.store.read.bind(f.store);
 f.store.read=async(id,page)=>{assert(page.limit<=64);return read(id,{...page,limit:Math.min(page.limit,7)});};
 const after=await f.service.participantHistory(ROOM_ID,ALICE_CID,{after:original.length,limit:1});
 assert.deepEqual(after.map(x=>({text:x.text,seq:x.seq})),[{text:'After hidden activity',seq:original.length+1}]);
});

test('wildcard grant requests cannot bootstrap authority through participant dispatch', async () => {
  const f = await sharedCommandFixture();
  const call = f.registry.get(ROOM_ID).runtimeCommands.sharedCommand;
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.show' });
  const before = await f.service.showRoom(ROOM_ID);
  for (const command of ['*', 'room.*']) {
    for (const context of [sharedContext, { ...sharedContext, sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider'), sender_name: 'Owner' }]) {
      assert.deepEqual(await call('room.command.grant', { caller_cid: ALICE_CID, command }, context), {
        ok: false, error: 'unauthorized',
      });
      assert.deepEqual(await call('room.command.role.set', { role: 'builder', commands: [command] }, context), {
        ok: false, error: 'unauthorized',
      });
    }
  }
  assert.deepEqual(await f.service.showRoom(ROOM_ID), before, 'denied grant writes preserve durable room state');
});

test('wildcard namespace grants delegate shared commands without granting unrelated command families', async () => {
  const f = await sharedCommandFixture();
  const commands = f.registry.get(ROOM_ID).runtimeCommands;
  await assert.rejects(f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: OUTSIDER_CID, command: '*' }), /not an active room identity/);
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.*' });
  assert.equal((await commands.sharedCommand('room.show', {}, sharedContext)).ok, true);
  const identity = (await f.service.showRoom(ROOM_ID)).identity_cid;
  assert.equal((await commands.sharedCommand('room.rebind', {}, sharedContext)).ok, true);
  assert.equal((await f.service.showRoom(ROOM_ID)).identity_cid, identity);
  assert.equal((await commands.sharedCommand('room.show', {}, sharedContext)).ok, true);
  assert.deepEqual(await commands.listMembers({}, sharedContext), { ok: false, error: 'unauthorized' });
  const participants = (await f.store.load(ROOM_ID)).seats.map(s => s.participant_id);
  const thread = { topic: 'Wildcard', participant_ids: participants, idempotency_key: 'wildcard' };
  assert.deepEqual(await commands.startThread(thread, sharedContext), { ok: false, error: 'unauthorized' });
  assert.deepEqual(await commands.sharedCommand('room.show', {}, { ...sharedContext, sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('outsider') }), { ok: false, error: 'unauthorized' });
  assert.deepEqual(await commands.sharedCommand('room.show', { room_id: ROOM_ID }, sharedContext), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await commands.sharedCommand('room.*', {}, sharedContext), { ok: false, error: 'invalid_request' });
  assert.equal((await commands.sharedCommand('room.command.grant', { caller_cid: BOB_CID, command: '*' }, sharedContext)).ok, true);
  const bob = { ...sharedContext, sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('bob') };
  assert.equal((await commands.listMembers({}, bob)).ok, true);
  assert.equal((await commands.startThread(thread, bob)).ok, true);
  await f.service.removeParticipant(ROOM_ID, { participant: BOB_CID });
  assert.deepEqual(await commands.listMembers({}, bob), { ok: false, error: 'unauthorized' });
  assert.equal((await f.service.runtimeCommandGrants(ROOM_ID)).some(g => g.caller_cid === BOB_CID), false);
});

test('wildcard revocation removes only the stored pattern and preserves exact and role grants', async () => {
  const f = await sharedCommandFixture();
  const call = f.registry.get(ROOM_ID).runtimeCommands.sharedCommand;
  for (const command of ['*', 'room.show']) await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command });
  assert.equal((await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: '*' })).length, 2);
  await f.service.setRuntimeRoleCommands(ROOM_ID, { role: 'builder', commands: ['room.briefing.*'] });
  await f.service.revokeRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.*' });
  assert.equal((await f.service.runtimeCommandGrants(ROOM_ID)).length, 2);
  await f.service.revokeRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: '*' });
  assert.deepEqual(await f.service.revokeRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: '*' }), [{ caller_cid: ALICE_CID, command: 'room.show' }]);
  assert.equal((await call('room.show', {}, sharedContext)).ok, true);
  assert.equal((await call('room.briefing.role.set', { role: 'builder', text: 'Wildcard role' }, sharedContext)).ok, true);
  assert.deepEqual(await call('room.settings', { status: 'denied' }, sharedContext), { ok: false, error: 'unauthorized' });
  await f.service.setRuntimeRoleCommands(ROOM_ID, { role: 'builder', commands: [] });
  assert.deepEqual(await call('room.briefing.role.set', { role: 'builder', text: 'Denied' }, sharedContext), { ok: false, error: 'unauthorized' });
});

test('wildcard grants cover future and replaced consumers while publication and registration still gate execution', async (t) => {
  for (const pattern of ['*', 'consumer.*']) {
    const f = await consumerFixture(t);
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: pattern });
    await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
    const packet = f.registry.get(ROOM_ID);
    const call = packet.runtimeCommands.consumerCommands[0].handler;
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: f.definition.name });
    await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 1, definition: { ...f.definition, description: 'Replaced' } });
    assert.deepEqual(await f.service.runtimeCommandGrants(ROOM_ID), [{ caller_cid: ALICE_CID, command: pattern }]);
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
    await f.service.deleteConsumerCommand(ROOM_ID, { expected_revision: 2, name: f.definition.name });
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
    const register = packet.registerRuntimeCommands.bind(packet);
    packet.registerRuntimeCommands = async () => { throw new Error('publication unavailable'); };
    await f.service.registerConsumerCommand(ROOM_ID, { expected_revision: 3, definition: f.definition });
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
    packet.registerRuntimeCommands = register;
    await f.service.reloadConsumerCommands(ROOM_ID);
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
    await f.service.revokeRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: pattern });
    await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.*' });
    assert.deepEqual(await call({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
  }
});

test('wildcard CID and role grants survive disk restart and still enforce lifecycle and membership', async (t) => {
  const f = await consumerFixture(t);
  const { CoworkStore } = await import('../src/storage.ts');
  const stateDir = `${f.root}/state`;
  const disk = new CoworkStore(stateDir);
  await disk.create(await f.store.load(ROOM_ID));
  const service = new RoomService(disk, f.registry, { consumerCommands: f.config });
  await service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'room.*' });
  await service.setRuntimeRoleCommands(ROOM_ID, { role: 'builder', commands: ['consumer.*'] });
  await service.registerConsumerCommand(ROOM_ID, { expected_revision: 0, definition: f.definition });
  const restoredDisk = new CoworkStore(stateDir);
  const restoredRegistry = new FakeRegistry();
  const room = await restoredDisk.load(ROOM_ID);
  restoredRegistry.restoreResult = new FakePacket(room.identity_name, room.identity_cid);
  const restored = new RoomService(restoredDisk, restoredRegistry, { consumerCommands: f.config });
  await restored.recoverPacket(ROOM_ID);
  assert.deepEqual(await restored.runtimeCommandGrants(ROOM_ID), [{ caller_cid: ALICE_CID, command: 'room.*' }]);
  assert.deepEqual(await restored.runtimeRoleCommandGrants(ROOM_ID), [{ role: 'builder', commands: ['consumer.*'] }]);
  const commands = restoredRegistry.get(ROOM_ID).runtimeCommands;
  assert.equal((await commands.sharedCommand('room.show', {}, sharedContext)).ok, true);
  const consumer = commands.consumerCommands[0].handler;
  assert.deepEqual(await consumer({ id: 1 }, sharedContext), { ok: false, error: 'consumer_handler_unavailable' });
  const bob = { ...sharedContext, sender_cid: CALLER_PRINCIPAL_CID, sender_agent_id: agentId('bob') };
  assert.deepEqual(await consumer({ id: 1 }, bob), { ok: false, error: 'consumer_handler_unavailable' });
  await restored.removeParticipant(ROOM_ID, { participant: BOB_CID });
  assert.deepEqual(await consumer({ id: 1 }, bob), { ok: false, error: 'unauthorized' });
  const active = await restoredDisk.load(ROOM_ID);
  await restoredDisk.save({ ...active, lifecycle_request: { request_id: 'close-pending', command: 'room.close', caller_cid: ALICE_CID, accepted_at: active.activated_at, state: 'pending' } });
  assert.deepEqual(await commands.sharedCommand('room.show', {}, sharedContext), { ok: false, error: 'room_unavailable' });
  assert.deepEqual(await consumer({ id: 1 }, sharedContext), { ok: false, error: 'unauthorized' });
});

test('contact deletion reconciles active seats once across duplicate wakes and restart, preserving admissions', async () => {
  const f = evolutionFixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, ALICE_CID, 'Same name');
  await admit(f, invite, BOB_CID, 'Same name');
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: ALICE_CID, command: 'list-members' });
  const before = await f.service.showRoom(ROOM_ID);
  const packet = f.registry.get(ROOM_ID);
  // Refresh, not the stale cache or event, proves absence.
  packet.refreshContacts = async () => { packet.contacts = packet.contacts.filter(c => c.address !== ALICE_CID); };
  await Promise.all([f.service.notifyRoom(ROOM_ID, 'contact_removed'), f.service.notifyRoom(ROOM_ID, 'contact_removed')]);
  const after = await f.service.showRoom(ROOM_ID);
  const alice = after.seats.find(s => s.identity === ALICE_CID);
  assert.equal(alice.state, 'removed');
  assert.equal(alice.removal_reason, 'contact_absent');
  assert.equal(alice.accepted_at, before.seats.find(s => s.identity === ALICE_CID).accepted_at);
  assert.equal(after.membership_epoch, before.membership_epoch + 1);
  assert.equal(after.command_grants.some(g => g.caller_cid === ALICE_CID), false);
  assert.deepEqual(after.invites, before.invites);
  const restarted = new RoomService(f.store, f.registry);
  await restarted.notifyRoom(ROOM_ID, 'contact_removed');
  assert.deepEqual((await restarted.showRoom(ROOM_ID)).seats, after.seats);
  const sent = [];
  packet.send = async cid => { sent.push(cid); return { status: 'queued', wire_id: 'remaining' }; };
  const post = await restarted.postMessage(ROOM_ID, { text: 'Still delivering' });
  assert.deepEqual(post.recipient_identities, [BOB_CID]);
  assert.deepEqual(sent, [BOB_CID]);
});

test('missed deletion recovers from contacts, pending admissions and present contacts survive late events', async () => {
  const f = evolutionFixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, ALICE_CID, 'Alice');
  const packet = f.registry.get(ROOM_ID);
  await f.service.notifyRoom(ROOM_ID, 'contact_removed');
  assert.equal((await f.service.showRoom(ROOM_ID)).seats[0].state, 'active', 'late notice cannot remove a present CID');
  packet.contacts = [];
  const restarted = new RoomService(f.store, f.registry);
  await restarted.reconcileRoom(ROOM_ID);
  assert.equal((await restarted.showRoom(ROOM_ID)).seats[0].state, 'removed');
  const epoch = (await restarted.showRoom(ROOM_ID)).membership_epoch;
  await restarted.reconcileRoom(ROOM_ID);
  assert.equal((await restarted.showRoom(ROOM_ID)).membership_epoch, epoch);
  // An external invitation awaiting asynchronous verification is not a departure.
  const g = evolutionFixture();
  await create(g);
  await g.service.acceptExternalInvite(ROOM_ID, { invite: packInvite(Buffer.from('test-invite')), role: 'builder' });
  const pending = (await g.service.showRoom(ROOM_ID)).seats;
  await g.service.notifyRoom(ROOM_ID, 'contact_removed');
  assert.deepEqual((await g.service.showRoom(ROOM_ID)).seats, pending);
});

test('failed contact refresh cannot evict members, and late deletion after readmission preserves the new seat', async () => {
  const f = evolutionFixture();
  await create(f);
  const { invite } = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'builder', min_accepts: 1 });
  await admit(f, invite, ALICE_CID, 'Alice');
  const packet = f.registry.get(ROOM_ID);
  const before = await f.service.showRoom(ROOM_ID);
  packet.refreshContacts = async () => { throw new Error('contact fetch unavailable'); };
  await assert.rejects(f.service.notifyRoom(ROOM_ID, 'contact_removed'), /contact fetch unavailable/);
  assert.deepEqual(await f.service.showRoom(ROOM_ID), before);
  packet.refreshContacts = async () => {};
  packet.contacts = [];
  await f.service.notifyRoom(ROOM_ID, 'contact_removed');
  const oldSeat = (await f.service.showRoom(ROOM_ID)).seats[0];
  packet.supportsInviteProvenance = true;
  const next = await f.service.createInvite(ROOM_ID, { mode: 'public', role: 'reviewer', min_accepts: 1 });
  packet.contacts = [{ name: 'Renamed', address: ALICE_CID, accepted_via_invite_id: next.invite.invite_id }];
  await f.service.reconcileRoom(ROOM_ID);
  const readmitted = await f.service.showRoom(ROOM_ID);
  assert.equal(readmitted.seats.length, 2);
  assert.equal(readmitted.seats[1].state, 'active');
  assert.notEqual(readmitted.seats[1].participant_id, oldSeat.participant_id);
  await f.service.notifyRoom(ROOM_ID, 'contact_removed');
  assert.deepEqual((await f.service.showRoom(ROOM_ID)).seats, readmitted.seats);
  assert.equal((await f.service.showRoom(ROOM_ID)).membership_epoch, readmitted.membership_epoch);
});


test('runtime command readers pause while provisioning and resume after activation', async () => {
  const f = fixture();
  await create(f);
  const packet = f.registry.get(ROOM_ID);
  assert.equal(await packet.runtimeCommands.shouldPause(), true);
  const saved = await f.store.load(ROOM_ID);
  await f.store.save({ ...saved, state: 'active', activated_at: TIMES[1] });
  assert.equal(await packet.runtimeCommands.shouldPause(), false);
});

test('planned role counts hold Owner-only activation before member invites exist', async () => {
  const f = fixture();
  const requirements = [{ role: 'Owner', count: 1 }, { role: 'Developer', count: 2 }];
  await f.service.createRoom({ goal: 'Whole team', briefing: 'Wait for everyone.', activation_requirements: requirements });
  const packet = f.registry.get(ROOM_ID);
  packet.supportsInviteProvenance = true;
  await f.service.acceptExternalInvite(ROOM_ID, { role: 'Owner', invite: packInvite(Buffer.from('owner-public')), expected_cid: fixtureAddress('external', 'AB'.repeat(32)) });
  packet.contacts = [{ name: 'Owner', address: fixtureAddress('external', 'AB'.repeat(32)) }];
  let room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.state, 'provisioning');
  assert.deepEqual((await f.store.load(ROOM_ID)).activation_requirements, requirements);
  assert.equal(f.store.records.get(ROOM_ID).filter(r => r.kind === 'message' && r.category === 'briefing').length, 0);
  const dev = await f.service.createInvite(ROOM_ID, { role: 'Developer', mode: 'public', min_accepts: 1 });
  packet.contacts.push({ name: 'Dev1', address: ALICE_CID, accepted_via_invite_id: dev.invite.invite_id });
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.state, 'provisioning', 'satisfied issued invites do not replace sealed planned counts');
  const observer = await f.service.createInvite(ROOM_ID, { role: 'Observer', mode: 'public', min_accepts: 1 });
  packet.contacts.push({ name: 'Observer', address: OUTSIDER_CID, accepted_via_invite_id: observer.invite.invite_id });
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.state, 'provisioning', 'unplanned role cannot fill missing planned seat');
  // Reconstruct the service from serialized durable state before the last seat arrives.
  const persisted = JSON.parse(JSON.stringify(await f.store.load(ROOM_ID)));
  await f.store.save(persisted);
  let resumedMessageIndex = 0;
  f.service = new RoomService(f.store, f.registry, {
    messageId: () => MESSAGE_IDS[resumedMessageIndex++],
    now: () => '2026-08-02T10:12:00.000Z',
  });
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.state, 'provisioning', 'reload cannot bypass the missing planned role');
  assert.deepEqual(room.activation_requirements, requirements);
  assert.deepEqual(room.seats, persisted.seats, 'reload preserves admitted participants');
  assert.equal(f.store.records.get(ROOM_ID).filter(r => r.kind === 'message' && r.category === 'briefing').length, 0);
  packet.contacts.push({ name: 'Dev2', address: BOB_CID, accepted_via_invite_id: dev.invite.invite_id });
  room = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(room.state, 'active');
  const records = structuredClone(f.store.records.get(ROOM_ID));
  assert.equal(records.filter(r => r.kind === 'message' && r.category === 'briefing').length, 1);
  assert.equal(records.filter(r => r.kind === 'relay_intent').length, 4, 'briefing covers every admitted seat');
  await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual(f.store.records.get(ROOM_ID), records, 'briefing activation is not repeated');
  const originalSeats = structuredClone(room.seats);
  const activatedAt = room.activated_at;
  packet.contacts.push({ name: 'Dev3', address: fixtureAddress('dev3'), accepted_via_invite_id: dev.invite.invite_id });
  const extended = await f.service.reconcileRoom(ROOM_ID);
  assert.equal(extended.state, 'active');
  assert.equal(extended.activated_at, activatedAt);
  assert.deepEqual(extended.activation_requirements, requirements);
  assert.deepEqual(extended.seats.filter(seat => seat.identity !== fixtureAddress('dev3')), originalSeats);
  assert.equal(extended.seats.length, originalSeats.length + 1);
  const extendedRecords = structuredClone(f.store.records.get(ROOM_ID));
  const addedRecords = extendedRecords.slice(records.length);
  assert.deepEqual(extendedRecords.slice(0, records.length), records, 'original briefing records remain unchanged');
  assert.deepEqual(addedRecords.filter(r => r.kind === 'message' && r.category === 'briefing').map(r => r.recipient_identities), [[fixtureAddress('dev3')]], 'additional briefing targets only the new seat');
  assert.deepEqual(addedRecords.filter(r => r.kind === 'relay_intent').map(r => r.recipient_identity), [fixtureAddress('dev3')]);
  assert.equal(addedRecords.filter(r => r.kind === 'relay_intent').length, 1, 'only new seat receives briefing');
  await f.service.reconcileRoom(ROOM_ID);
  assert.deepEqual((await f.service.showRoom(ROOM_ID)).seats, extended.seats);
  assert.deepEqual(f.store.records.get(ROOM_ID), extendedRecords, 'new seat briefing is sent only once');
  await assert.rejects(f.service.updateRoom(ROOM_ID, { activation_requirements: [] }), /unrecognized/i);
});

test('invalid planned activation role counts fail before packet creation', async () => {
  for (const activation_requirements of [[{role:'Developer',count:0}], [{role:'Developer',count:1},{role:'Developer',count:2}]]) {
    const f=fixture();
    await assert.rejects(f.service.createRoom({goal:'Plan',briefing:'Plan',activation_requirements}));
    assert.equal(f.registry.createCalls.length,0);
  }
});

test('owner admission gives each same-Principal identity a distinct seat and command authority', async () => {
  const f = fixture({ now: () => TIMES[0] });
  const room = await create(f);
  const packet = f.registry.get(ROOM_ID);
  const alice = fixtureAddress('alice', room.identity_cid);
  const bob = fixtureAddress('bob', room.identity_cid);
  packet.localPeers = [{ name: 'Same label', address: alice }, { name: 'Same label', address: bob }];
  await assert.rejects(f.service.admitLocal(ROOM_ID, { identity: fixtureAddress('alice'), role: 'builder' }), /absent/);
  const first = await f.service.admitLocal(ROOM_ID, { identity: alice, role: 'builder' });
  assert.deepEqual(await f.service.admitLocal(ROOM_ID, { identity: alice, role: 'builder' }), first);
  const second = await f.service.admitLocal(ROOM_ID, { identity: bob, role: 'builder' });
  assert.notEqual(first.participant_id, second.participant_id);
  const current = await f.store.load(ROOM_ID);
  assert.equal(current.state, 'active');
  assert.equal(current.membership_epoch, 2);
  assert.equal(packet.addCalls.length, 0);
  assert.equal(packet.mintCalls.length, 0);
  await f.service.grantRuntimeCommand(ROOM_ID, { caller_cid: alice, command: 'list-members' });
  const commands = packet.runtimeCommands;
  const commandContext = { sender_cid: room.identity_cid, sender_name: 'Same label', request_wire_id: 'test' };
  const authorized = await commands.listMembers({}, { ...commandContext, sender_agent_id: agentId('alice') });
  const unauthorized = await commands.listMembers({}, { ...commandContext, sender_agent_id: agentId('bob') });
  assert.equal(authorized.ok, true);
  assert.deepEqual(unauthorized, { ok: false, error: 'unauthorized' });
  const authored = await f.service.postMessage(ROOM_ID, { text: 'Principal address check' });
  assert.equal(authored.author.identity, fixtureAddress(room.identity_name, room.identity_cid));
});
