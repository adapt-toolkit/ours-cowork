import { agentId, ROOM_AGENT_ID } from './fixtures/principal.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Ajv from 'ajv';
import { OursError } from '@ours.network/sdk';
import {
  ContactAlreadyAbsentError,
  LegacyCoworkStateError,
  PacketRegistry,
  RoomIdentityMismatchError,
  SdkRoomPacket,
} from '../src/packets.ts';
import { SharedOursHost } from '../src/ours-runtime.ts';
import { StartThreadInputSchema } from '../src/thread-contracts.ts';

const ROOM_ID = '01jz6y7n8p9q0r1s2t3v4w5x6y';
const IDENTITY = 'cowork:Room 01jz6y7n';
const NAMED_IDENTITY = 'cowork:Release room';
const CID = 'AB'.repeat(32);
const ROOM = { id: ROOM_AGENT_ID, name: IDENTITY, principalCid: CID }, ADDRESS = `${ROOM_AGENT_ID}@${CID}`;
const MESSAGE_WIRE = 'core-message-wire-in';
const SECOND_MESSAGE_WIRE = 'core-message-wire-second';
const FILE_WIRE = '22'.repeat(32);
const PARENT_WIRE = 'core-message-wire-parent';
const PARENT_FILE_WIRE = '44'.repeat(32);
const MESSAGE_OUT_WIRE = '55'.repeat(32);
const FILE_OUT_WIRE = '66'.repeat(32);

class FakeClient {
  contacts = [];
  origins;
  invites = [];
  messages = [];
  messageHistory = new Map();
  files = [];
  bytes = new Map();
  calls = [];
  chooseResult = { ...ROOM, address: ADDRESS, switchedFrom: null };
  chooseFailure;
  registeredCommands = [];
  createFailure;

  async chooseIdentity(input) {
    this.calls.push(['chooseIdentity', input]);
    if (this.chooseFailure) throw this.chooseFailure;
    return this.chooseResult;
  }

  async createIdentity(input) {
    this.calls.push(['createIdentity', input]);
    if (this.createFailure) throw this.createFailure;
    return { info: { id: ROOM_AGENT_ID, name: input.name, principalCid: CID, address: ADDRESS } };
  }

  async listContacts() {
    return {
      contacts: structuredClone(this.contacts),
      ...(this.origins === undefined ? {} : { origins: structuredClone(this.origins) }),
    };
  }
  async listInvites() { return structuredClone(this.invites); }
  async listIncomingMessages() { return structuredClone(this.messages); }
  async listIncomingFiles() { return structuredClone(this.files); }

  async registerCommands(commands) {
    this.registeredCommands = commands;
    this.calls.push(['registerCommands', commands.map(({ handler: _handler, ...command }) => structuredClone(command))]);
  }

  async getHistoryItem(input) {
    this.calls.push(['getHistoryItem', structuredClone(input)]);
    return structuredClone(this.messageHistory.get(input.wire_id) ?? null);
  }

  async getFiles(input) {
    this.calls.push(['getFiles', structuredClone(input)]);
    const selected = this.files.filter((file) => input.wire_ids.includes(file.wire_id) && file.status === 'unread');
    for (const file of selected) {
      file.status = 'read';
      file.inbox_state = 'read';
    }
    return {
      files: selected.map((file) => ({
        file_id: file.file_id,
        wire_id: file.wire_id,
        from: file.from,
        filename: file.filename,
        path: file.blob_path,
        mime: file.mime,
        size: file.size,
        sha256: file.sha256,
        status: 'processed',
        date: file.date,
        kind: file.kind,
        sender: file.from.name,
      })),
      text: '', mode: 'selected', requested: input.wire_ids,
      remaining: this.files.filter((file) => file.status === 'unread').length,
    };
  }

  async fetchFile(wireId) {
    this.calls.push(['fetchFile', wireId]);
    return Uint8Array.from(this.bytes.get(wireId) ?? []);
  }

  async getMessages(input = {}) {
    this.calls.push(['getMessages', structuredClone(input)]);
    const limit = input.limit ?? this.messages.length;
    const selected = this.messages
      .filter((message) => message.status === 'unread')
      .sort((left, right) => left.seq - right.seq)
      .slice(0, limit);
    const histories = selected.map((message) => {
      message.status = 'read';
      message.inbox_state = 'read';
      const history = this.messageHistory.get(message.wire_id);
      history.status = 'read';
      history.inbox_state = 'read';
      return structuredClone(history);
    });
    return {
      messages: histories,
      remaining: this.messages.filter((message) => message.status === 'unread').length,
    };
  }

  async sendMessage(input) {
    this.calls.push(['sendMessage', structuredClone(input)]);
    return {
      kind: 'sent', wireId: MESSAGE_OUT_WIRE, wire_id: MESSAGE_OUT_WIRE,
      sent: true, history_stored: false,
    };
  }

  async sendFile(input) {
    this.calls.push(['sendFile', structuredClone(input)]);
    return {
      kind: 'sent', wireId: FILE_OUT_WIRE, wire_id: FILE_OUT_WIRE,
      sent: true, history_stored: false, filename: input.filename,
      bytes: Buffer.from(input.data_base64, 'base64').length, mime: input.mime,
    };
  }

  async generateInvite(input) {
    this.calls.push(['generateInvite', structuredClone(input)]);
    return { blob: 'invite-blob', inviteId: 'invite-1', mode: input.mode };
  }

  async revokeInvite(input) {
    this.calls.push(['revokeInvite', structuredClone(input)]);
    return { revoked: true, wasPublic: false };
  }

  async addContact(input) {
    this.calls.push(['addContact', structuredClone(input)]);
    return { address: `${agentId('peer')}@${CID}`, agentName: 'peer', contactName: 'Peer', agentId: agentId('peer') };
  }

  async removeContact(input) {
    this.calls.push(['removeContact', structuredClone(input)]);
    return { name: 'Peer', address: input.address, notified: true };
  }

  async removeIdentity(input) { this.calls.push(['removeIdentity', structuredClone(input)]); }
  async close() {}
  async releaseLease() { this.calls.push(['releaseLease']); return { released: [IDENTITY] }; }
}

function blankClient() { return new FakeClient(); }

test('room packet single-flights typed lease recovery and retries only rejected operations', async () => {
  const client = blankClient();
  let rejected = 2;
  client.sendMessage = async (input) => {
    client.calls.push(['sendMessage', structuredClone(input)]);
    if (rejected-- > 0) throw Object.assign(new Error('lost lease'), { code: 'NOT_BOUND' });
    return { kind: 'sent', wireId: MESSAGE_OUT_WIRE };
  };
  const packet = new SdkRoomPacket(ROOM, client);
  const results = await Promise.all([
    packet.send(CID, 'one'),
    packet.send(CID, 'two'),
  ]);
  assert.deepEqual(results.map((result) => result.status), ['queued', 'queued']);
  assert.equal(client.calls.filter(([name]) => name === 'chooseIdentity').length, 1);
  assert.equal(client.calls.filter(([name]) => name === 'sendMessage').length, 4);
});

test('room packet fails CID mismatch immediately without retry or operation replay', async () => {
  const client = blankClient();
  client.chooseResult = { name: IDENTITY, principalCid: 'CD'.repeat(32), switchedFrom: null };
  client.sendMessage = async () => { throw Object.assign(new Error('lost lease'), { code: 'BINDING_REASSIGNED' }); };
  const packet = new SdkRoomPacket(ROOM, client, { sleep: async () => assert.fail('must not back off') });
  await assert.rejects(packet.send(CID, 'unsafe'), RoomIdentityMismatchError);
  assert.equal(client.calls.filter(([name]) => name === 'chooseIdentity').length, 1);
});

test('room packet never force-binds or replays when a competing live session owns the identity', async () => {
  const client = blankClient();
  let sends = 0;
  client.sendMessage = async () => {
    sends += 1;
    throw Object.assign(new Error('lost lease'), { code: 'NOT_BOUND' });
  };
  client.chooseFailure = Object.assign(new Error('owned elsewhere'), { code: 'BOUND_ELSEWHERE' });
  const packet = new SdkRoomPacket(ROOM, client);
  await assert.rejects(packet.send(CID, 'do not steal'), (error) => error.code === 'BOUND_ELSEWHERE');
  assert.equal(sends, 1);
  assert.deepEqual(client.calls.filter(([name]) => name === 'chooseIdentity'), [
    ['chooseIdentity', { id: ROOM_AGENT_ID, force: false }],
  ]);
});

test('room packet retries explicitly transient rebind transport errors with bounded backoff', async () => {
  const client = blankClient();
  let attempts = 0;
  client.chooseIdentity = async (input) => {
    client.calls.push(['chooseIdentity', input]);
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    return client.chooseResult;
  };
  const delays = [];
  const packet = new SdkRoomPacket(ROOM, client, {
    sleep: async (ms) => { delays.push(ms); }, random: () => 0.5,
  });
  assert.equal((await packet.rebind()).status, 'rebound');
  assert.deepEqual(delays, [100, 200]);
});

test('contact-only reconciliation also auto-recovers a lost lease without recursive recovery', async () => {
  const client = blankClient();
  const original = client.listContacts.bind(client);
  let first = true;
  client.listContacts = async () => {
    if (first) {
      first = false;
      throw Object.assign(new Error('not bound'), { code: 'NOT_BOUND' });
    }
    return original();
  };
  const packet = new SdkRoomPacket(ROOM, client);
  await packet.refreshContacts();
  assert.equal(client.calls.filter(([name]) => name === 'chooseIdentity').length, 1);
});

test('SDK room packet maps message/file/reply state and uses only typed public operations', async () => {
  const client = blankClient();
  client.contacts = [{ name: 'Peer', address: CID }];
  client.origins = {
    [CID]: 'invite-1',
  };
  client.invites = [{ invite_id: 'invite-1', mode: 'one_time', assigned: '', created: 'now' }];
  client.messages = [{
    seq: 1,
    msg_id: 7,
    from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'),
    occurred_at_ms: Date.parse('2026-08-15T08:00:00Z'),
    date: '2026-08-15T08:00:00+00:00',
    encryption: 'e2e',
    inbox_state: 'unread',
    status: 'unread',
    wire_id: MESSAGE_WIRE,
    reply_to: { wire_id: PARENT_WIRE, sentence: 2 },
  }];
  client.messageHistory.set(MESSAGE_WIRE, {
    ...client.messages[0],
    peer: { id: CID, name: 'Peer' }, direction: 'in', text: 'reply body', body: 'reply body',
    transport: 'double_ratchet', delivery_state: null, human_read_at_ms: null,
  });
  const bytes = Buffer.from([0, 1, 2, 255]);
  client.files = [{
    seq: 2,
    file_id: 9,
    wire_id: FILE_WIRE,
    from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'),
    peer: { id: CID, name: 'Peer' },
    direction: 'in',
    filename: 'proof.bin',
    mime: 'application/octet-stream',
    size: 4,
    byte_length: 4,
    occurred_at_ms: Date.parse('2026-08-15T08:00:01Z'),
    encryption: 'e2e',
    inbox_state: 'unread',
    status: 'unread',
    delivery_state: null,
    human_read_at_ms: null,
    date: '2026-08-15T08:00:01Z',
    sha256: '3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56',
    reply_to: { wire_id: PARENT_FILE_WIRE },
    blob_path: '/identity/blobs/proof.bin',
    kind: 'file',
  }];
  client.bytes.set(FILE_WIRE, bytes);

  const packet = new SdkRoomPacket(ROOM, client);
  await packet.refresh();

  assert.equal(packet.supportsInviteProvenance, true);
  assert.deepEqual(packet.listContacts(), [{
    ...client.contacts[0],
    accepted_via_invite_id: client.origins[CID],
  }]);
  assert.deepEqual(packet.listInvites(), [{ invite_id: 'invite-1', mode: 'one_time' }]);
  assert.deepEqual(await packet.listUnreadMessages(32), [{
    msg_id: 7,
    sender_id: `${agentId('peer')}@${CID}`,
    sender_name: 'Peer',
    text: 'reply body',
    date: '2026-08-15T08:00:00.000Z',
    wire_id: MESSAGE_WIRE,
    reply_to: { wire_id: PARENT_WIRE, sentence: 2 },
  }]);
  const unreadFiles = await packet.listUnreadFiles(32);
  assert.deepEqual(unreadFiles, [{
    file_id: 9,
    sender_id: `${agentId('peer')}@${CID}`,
    sender_name: 'Peer',
    filename: 'proof.bin',
    mime: 'application/octet-stream',
    data: Buffer.from([0, 1, 2, 255]),
    date: '2026-08-15T08:00:01.000Z',
    wire_id: FILE_WIRE,
    reply_to: { wire_id: PARENT_FILE_WIRE },
  }]);
  assert.deepEqual(client.calls.slice(0, 2), [
    ['getHistoryItem', { wire_id: MESSAGE_WIRE }],
    ['fetchFile', FILE_WIRE],
  ]);
  await packet.acknowledgeFile(unreadFiles[0]);
  assert.deepEqual(client.calls[2], ['getFiles', { wire_ids: [FILE_WIRE] }]);

  assert.deepEqual(await packet.send(CID, 'hello', { wire_id: PARENT_WIRE, sentence: 3 }), {
    status: 'queued', wire_id: MESSAGE_OUT_WIRE,
  });
  assert.deepEqual(await packet.sendFile(
    CID, 'proof.bin', 'application/octet-stream', Buffer.from([4, 5]), { wire_id: PARENT_FILE_WIRE },
  ), { status: 'queued', wire_id: FILE_OUT_WIRE });
  assert.deepEqual(client.calls.find(([name]) => name === 'sendMessage'), ['sendMessage', {
    address: CID, text: 'hello', reply_to_wire_id: PARENT_WIRE, reply_to_sentence: 3,
  }]);
  assert.deepEqual(client.calls.find(([name]) => name === 'sendFile'), ['sendFile', {
    address: CID,
    data_base64: 'BAU=',
    filename: 'proof.bin',
    mime: 'application/octet-stream',
    reply_to_wire_id: PARENT_FILE_WIRE,
  }]);
});

test('SDK routing refusals settle text and file relays without retrying a missing address', async () => {
  const client = blankClient();
  const packet = new SdkRoomPacket(ROOM, client);
  const target = `${agentId('peer')}@${CID}`;
  client.sendMessage = async () => { throw new OursError('NOT_A_CONTACT', 'remote peer was removed'); };
  client.sendFile = async () => { throw new OursError('NO_SUCH_CONTACT', 'local peer is unavailable'); };
  assert.deepEqual(await packet.send(target, 'message'), { status: 'send_failed' });
  assert.deepEqual(await packet.sendFile(target, 'proof.bin', 'application/octet-stream', Buffer.from([1])),
    { status: 'send_failed' });
  const uncertain = new Error('SDK connection lost');
  client.sendMessage = async () => { throw uncertain; };
  await assert.rejects(packet.send(target, 'message'), (error) => error === uncertain);
});

test('SDK room packet promotes an older raced message through intake before acknowledging the expected row', async () => {
  const client = blankClient();
  client.messages = [7, 8].map((msg_id, index) => ({
    seq: index + 1,
    msg_id,
    from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'),
    occurred_at_ms: Date.parse('2026-08-15T08:00:00Z') + index,
    date: '2026-08-15T08:00:00Z',
    encryption: 'e2e',
    inbox_state: msg_id === 7 ? 'pending_introduction' : 'unread',
    status: msg_id === 7 ? 'pending_introduction' : 'unread',
    wire_id: msg_id === 7 ? MESSAGE_WIRE : SECOND_MESSAGE_WIRE,
    reply_to: null,
  }));
  client.messages[0].status = 'pending_introduction';
  for (const message of client.messages) client.messageHistory.set(message.wire_id, {
    ...message, peer: message.from, direction: 'in', text: `message ${message.msg_id}`,
    body: `message ${message.msg_id}`, transport: 'double_ratchet', delivery_state: null,
    human_read_at_ms: null,
  });
  const packet = new SdkRoomPacket(ROOM, client);
  const [expected] = await packet.listUnreadMessages(32);
  assert.equal(expected.msg_id, 8);
  client.messages[0].status = 'unread';
  client.messages[0].inbox_state = 'unread';
  client.messageHistory.get(MESSAGE_WIRE).status = 'unread';
  client.messageHistory.get(MESSAGE_WIRE).inbox_state = 'unread';
  const promoted = [];
  await packet.acknowledgeMessage(expected, async (item) => { promoted.push(item); });
  assert.deepEqual(promoted.map((item) => item.msg_id), [7]);
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'getMessages'),
    [['getMessages', { limit: 1 }], ['getMessages', { limit: 1 }]],
  );
  assert.equal(client.messages.every((message) => message.status === 'read'), true);
});

test('SDK room packet publishes only the bounded membership commands and keeps handlers local', async () => {
  const client = blankClient();
  const registerCommands = client.registerCommands.bind(client);
  let leaseLost = true;
  client.registerCommands = async (commands) => {
    if (leaseLost) {
      leaseLost = false;
      throw Object.assign(new Error('not bound'), { code: 'NOT_BOUND' });
    }
    return registerCommands(commands);
  };
  const packet = new SdkRoomPacket(ROOM, client);
  const handlers = {
    startThread: async () => ({ ok: true }),
    listMembers: async () => ({ ok: true }),
    removeMember: async () => ({ ok: true }),
  };
  await packet.registerRuntimeCommands(handlers);
  assert.deepEqual(client.registeredCommands.map((command) => command.name), [
    'start_thread', 'list-members', 'remove-member',
  ]);
  assert.equal(client.registeredCommands.some((command) => command.name === 'add-seat'), false);
  assert.equal(client.registeredCommands[0].handler, handlers.startThread);
  assert.equal(client.registeredCommands[1].handler, handlers.listMembers);
  assert.equal(client.registeredCommands[2].handler, handlers.removeMember);
  assert.deepEqual(client.registeredCommands[1].input_schema, {
    type: 'object', additionalProperties: false,
  });
  assert.deepEqual(client.registeredCommands[2].input_schema.required, [
    'participant_id', 'expected_membership_epoch', 'confirm',
  ]);
  assert.deepEqual(client.registeredCommands[2].input_schema.properties.confirm, { const: true });
  assert.equal(client.calls.filter(([name]) => name === 'chooseIdentity').length, 1);
});

test('start_thread catalog and server schema accept the same Unicode topic boundaries', async () => {
  const client = blankClient();
  const packet = new SdkRoomPacket(ROOM, client);
  const contexts = [];
  const handlers = {
    startThread: async (input, context) => {
      contexts.push(context);
      return { ok: true, normalized_topic: StartThreadInputSchema.parse(input).topic };
    },
    listMembers: async () => ({ ok: true }),
    removeMember: async () => ({ ok: true }),
  };
  await packet.registerRuntimeCommands(handlers);
  const command = client.registeredCommands.find(({ name }) => name === 'start_thread');
  assert(command);
  assert.deepEqual(command.input_schema.required, ['topic', 'participant_ids', 'idempotency_key']);
  assert.deepEqual(Object.keys(command.input_schema.properties).sort(), [
    'idempotency_key', 'participant_ids', 'topic',
  ]);
  assert.equal(command.input_schema.additionalProperties, false);
  const validate = new Ajv({ strict: true, validateFormats: false, unicodeRegExp: true }).compile(command.input_schema);
  const base = { participant_ids: [ROOM_ID], idempotency_key: 'request-1' };
  const cases = [
    ['61 emoji', '😀'.repeat(61), true],
    ['120 emoji', '😀'.repeat(120), true],
    ['121 emoji', '😀'.repeat(121), false],
    ['whitespace', ' \t ', false],
    ['NUL', 'bad\u0000topic', false],
    ['format', 'bad\u200btopic', false],
    ['padded', ' Review ', true],
    ['padded raw limit', ` ${'x'.repeat(118)} `, true],
    ['padded above raw limit', ` ${'x'.repeat(119)} `, false],
  ];
  for (const [label, topic, expected] of cases) {
    const input = { ...base, topic };
    assert.equal(validate(input), expected, `${label}: catalog`);
    assert.equal(StartThreadInputSchema.safeParse(input).success, expected, `${label}: server`);
  }
  const context = Object.freeze({ sender_cid: CID, sender_agent_id: agentId('peer'), sender_name: 'Peer', request_wire_id: 'wire-command' });
  assert.deepEqual(await command.handler({ ...base, topic: ' Review ' }, context), {
    ok: true, normalized_topic: 'Review',
  });
  assert.equal(contexts[0], context);
});

test('SDK room packet drains typed rows without exposing them as chat or losing a raced text row', async () => {
  const client = blankClient();
  const command = {
    seq: 1, msg_id: 7, from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'), status: 'unread',
    inbox_state: 'unread', wire_id: 'wire-command', message_kind: 'command',
  };
  const text = {
    seq: 2, msg_id: 8, from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'), status: 'unread',
    inbox_state: 'unread', wire_id: SECOND_MESSAGE_WIRE, message_kind: 'text',
    date: '2026-08-15T08:00:00Z', occurred_at_ms: Date.parse('2026-08-15T08:00:00Z'),
    reply_to: null,
  };
  client.messages = [command, text];
  client.messageHistory.set(SECOND_MESSAGE_WIRE, {
    ...text, peer: text.from, direction: 'in', text: 'raced text', body: 'raced text',
    date: '2026-08-15T08:00:00Z', reply_to: null,
  });
  const packet = new SdkRoomPacket(ROOM, client);
  assert.deepEqual(await packet.listUnreadMessages(32), []);

  const listIncomingMessages = client.listIncomingMessages.bind(client);
  let leaseLost = true;
  client.listIncomingMessages = async () => {
    if (leaseLost) {
      leaseLost = false;
      throw Object.assign(new Error('binding reassigned'), { code: 'BINDING_REASSIGNED' });
    }
    return listIncomingMessages();
  };
  client.getMessages = async (input) => {
    client.calls.push(['getMessages', structuredClone(input)]);
    command.status = 'read';
    command.inbox_state = 'read';
    return { messages: [], command_results: [], commands_handled: 1, remaining: 1 };
  };
  const unexpected = [];
  await packet.drainRuntimeCommands(async (item) => unexpected.push(item));
  assert.deepEqual(unexpected, []);
  assert.equal(client.calls.filter(([name]) => name === 'chooseIdentity').length, 1);
  assert.deepEqual(await packet.listUnreadMessages(32), [{
    msg_id: 8, sender_id: `${agentId('peer')}@${CID}`, sender_name: 'Peer', text: 'raced text',
    date: '2026-08-15T08:00:00.000Z', wire_id: SECOND_MESSAGE_WIRE, reply_to: null,
  }]);
  assert.equal(text.status, 'unread');

  // If the SDK snapshot races and returns an ordinary row, Cowork hands that
  // row straight to intake instead of silently consuming it.
  command.status = 'unread';
  command.inbox_state = 'unread';
  client.getMessages = async () => {
    command.status = 'read';
    text.status = 'read';
    return {
      messages: [{
        ...structuredClone(client.messageHistory.get(SECOND_MESSAGE_WIRE)),
        status: 'read', inbox_state: 'read',
      }],
      command_results: [], commands_handled: 0, remaining: 0,
    };
  };
  await packet.drainRuntimeCommands(async (item) => unexpected.push(item));
  assert.deepEqual(unexpected.map((item) => item.wire_id), [SECOND_MESSAGE_WIRE]);
});

test('SDK room packet stops a text snapshot at the first typed ordering barrier', async () => {
  const client = blankClient();
  const rows = [
    { seq: 1, msg_id: 7, wire_id: MESSAGE_WIRE, message_kind: 'text', body: 'before command' },
    { seq: 2, msg_id: 8, wire_id: 'wire-command-barrier', message_kind: 'command', body: '{}' },
    { seq: 3, msg_id: 9, wire_id: SECOND_MESSAGE_WIRE, message_kind: 'text', body: 'after command' },
  ].map((row) => ({
    ...row,
    from: { id: CID, name: 'Peer', identity: 'peer', address: `${agentId('peer')}@${CID}` }, peer_agent_id: agentId('peer'),
    status: 'unread', inbox_state: 'unread', encryption: 'e2e', reply_to: null,
    date: '2026-08-15T08:00:00Z', occurred_at_ms: Date.parse('2026-08-15T08:00:00Z') + row.seq,
  }));
  client.messages = rows;
  for (const row of rows.filter((candidate) => candidate.message_kind === 'text')) {
    client.messageHistory.set(row.wire_id, {
      ...row, peer: row.from, direction: 'in', text: row.body,
      transport: 'double_ratchet', delivery_state: null, human_read_at_ms: null,
    });
  }
  const packet = new SdkRoomPacket(ROOM, client);
  const first = await packet.listUnreadMessages(32);
  assert.deepEqual(first.map((item) => item.text), ['before command']);
  await packet.acknowledgeMessage(first[0], async () => assert.fail('the oldest text must be exact'));

  client.getMessages = async (input) => {
    client.calls.push(['getMessages', structuredClone(input)]);
    rows[1].status = 'read';
    rows[1].inbox_state = 'read';
    return { messages: [], command_results: [], commands_handled: 1, remaining: 1 };
  };
  await packet.drainRuntimeCommands(async () => assert.fail('the typed row must not become chat'));
  assert.deepEqual((await packet.listUnreadMessages(32)).map((item) => item.text), ['after command']);
});

test('SDK room packet treats an empty message acknowledgement as an already-read expected row', async () => {
  const client = blankClient();
  const packet = new SdkRoomPacket(ROOM, client);
  await packet.acknowledgeMessage({
    msg_id: 9, sender_id: `${agentId('peer')}@${CID}`, sender_name: 'Peer', text: 'durable',
    date: '2026-08-15T08:00:00.000Z', wire_id: MESSAGE_WIRE, reply_to: null,
  }, async () => assert.fail('an empty response has no promoted row'));
  assert.deepEqual(client.calls, [['getMessages', { limit: 1 }]]);
});

test('SDK room packet reports a refused send without a relay wire ID', async () => {
  const client = blankClient();
  const packet = new SdkRoomPacket(ROOM, client);
  client.sendMessage = async () => ({ kind: 'refused', wireId: MESSAGE_OUT_WIRE, code: 'no_e2e_bundle' });
  assert.deepEqual(await packet.send(`${agentId('peer')}@${CID}`, 'message'), { status: 'send_failed' });
});

test('successful contact removal evicts only its target without a fallible post-mutation refresh', async () => {
  const client = blankClient();
  const otherCid = 'CD'.repeat(32);
  client.contacts = [
    { name: 'Peer', address: CID },
    { name: 'Other', address: otherCid },
  ];
  const packet = new SdkRoomPacket(ROOM, client);
  await packet.refresh();
  client.listContacts = async () => { throw new Error('post-mutation refresh failed'); };

  assert.deepEqual(await packet.removeContact(CID), {
    status: 'queued', notified: true, key_material_retained: true,
  });
  assert.deepEqual(packet.listContacts(), [{ name: 'Other', address: otherCid }]);
  assert.deepEqual(client.calls.find(([name]) => name === 'removeContact'), [
    'removeContact', { address: CID },
  ]);
});

test('contact removal translates only the SDK exact-target Unknown contact outcome', async () => {
  const client = blankClient();
  const packet = new SdkRoomPacket(ROOM, client);
  client.removeContact = async () => {
    throw new OursError('NO_SUCH_CONTACT', `identity "${IDENTITY}" has no contact ${agentId('peer')}@${CID}.`);
  };
  await assert.rejects(packet.removeContact(`${agentId('peer')}@${CID}`), (error) => {
    assert(error instanceof ContactAlreadyAbsentError);
    assert.equal(error.contactAddress, `${agentId('peer')}@${CID}`);
    return true;
  });

  const wrongTarget = new OursError(
    'TX_FAILED',
    `remove_contact failed: Error: Unknown contact: ${'CD'.repeat(32)}`,
  );
  client.removeContact = async () => { throw wrongTarget; };
  await assert.rejects(packet.removeContact(`${agentId('peer')}@${CID}`), (error) => error === wrongTarget);

  const unrelated = new OursError('TX_FAILED', 'remove_contact failed: transport unavailable');
  client.removeContact = async () => { throw unrelated; };
  await assert.rejects(packet.removeContact(`${agentId('peer')}@${CID}`), (error) => error === unrelated);
});

test('contact-only refresh succeeds without listing invites', async () => {
  const client = blankClient();
  client.contacts = [{ name: 'Peer', address: CID }];
  client.listInvites = async () => { throw new Error('invite listing unavailable'); };
  const packet = new SdkRoomPacket(ROOM, client);
  await packet.refreshContacts();
  assert.deepEqual(packet.listContacts(), client.contacts);
});

test('packet registry creates, restores, releases, and removes standard SDK identities', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-registry-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let notify;
  let unsubscribed = false;
  const clients = [];
  let available = new Set();
  const host = {
    async createClient() { const client = blankClient(); clients.push(client); return client; },
    async listIdentityNames(localNames) {
      return new Set([...available].filter((name) => localNames.has(name)));
    },
    onIdentityNotify(listener) { notify = listener; return () => { unsubscribed = true; }; },
    trackIdentity() { return () => {}; },
  };
  const events = [];
  const registry = new PacketRegistry(host, stateDir, { onNotify: (...parts) => events.push(parts) });
  const creating = clients.length;
  assert.equal(creating, 0);
  const createClient = blankClient();
  host.createClient = async () => { clients.push(createClient); return createClient; };
  const packet = await registry.create(ROOM_ID, IDENTITY, 'room bio');
  assert.equal(packet.cid, CID);
  assert.deepEqual(createClient.calls.slice(0, 1), [
    ['createIdentity', { name: IDENTITY, bio: 'room bio', type: 'application' }],
  ]);
  notify(ROOM_AGENT_ID);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [[ROOM_ID, 'message_received']]);
  await registry.destroy(ROOM_ID);
  assert(createClient.calls.some((call) => call[0] === 'removeIdentity' && call[1].id === ROOM_AGENT_ID));
  assert(createClient.calls.some((call) => call[0] === 'releaseLease'));

  const restoring = blankClient();
  available = new Set([IDENTITY]);
  host.createClient = async () => restoring;
  await registry.restore(ROOM_ID, ADDRESS, IDENTITY);
  await registry.unhostAll();
  assert(restoring.calls.some((call) => call[0] === 'releaseLease'));
  assert.equal(unsubscribed, true);
});

test('packet registry refuses pre-1.0 actor state with recreate and re-invite guidance', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-legacy-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const host = {
    createClient() { assert.fail('legacy state must fail before an SDK lease is created'); },
    listIdentityNames() { assert.fail('legacy state must fail before daemon identity discovery'); },
    onIdentityNotify() { return () => {}; },
    trackIdentity() { return () => {}; },
  };
  const registry = new PacketRegistry(host, stateDir);
  await assert.rejects(
    registry.restore(ROOM_ID, ADDRESS, `cowork-room-${ROOM_ID}`),
    (error) => error instanceof LegacyCoworkStateError && /recreate.*re-invite/i.test(error.message),
  );

  const live = join(stateDir, 'rooms', ROOM_ID, 'live');
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'state_data.bin'), 'legacy');
  await assert.rejects(
    registry.restore(ROOM_ID, ADDRESS, IDENTITY),
    (error) => error instanceof LegacyCoworkStateError && /pre-1\.0 custom packet/i.test(error.message),
  );
});

test('fresh provisioning rejects a colliding name without creating a lease or adopting by name', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-collision-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const host = {
    async listIdentityNames(localNames) {
      assert.deepEqual(localNames, new Set([NAMED_IDENTITY]));
      return new Set([NAMED_IDENTITY]);
    },
    async createClient() { assert.fail('a collision must fail before creating a client lease'); },
    onIdentityNotify() { return () => {}; },
    trackIdentity() { return () => {}; },
  };
  const registry = new PacketRegistry(host, stateDir);
  await assert.rejects(
    registry.create(ROOM_ID, NAMED_IDENTITY),
    (error) => error instanceof OursError
      && error.code === 'NAME_TAKEN'
      && /unproven.*refusing to adopt/i.test(error.message),
  );
});

test('registry preserves exact typed SDK name refusals and wraps unknown provisioning failures', async (t) => {
  for (const code of ['NAME_INVALID', 'NAME_TAKEN']) {
    const stateDir = mkdtempSync(join(tmpdir(), `cowork-sdk-${code.toLowerCase()}-`));
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
    const client = blankClient();
    const refusal = new OursError(code, `typed ${code}`);
    client.createFailure = refusal;
    const host = {
      async listIdentityNames() { return new Set(); }, async createClient() { return client; },
      onIdentityNotify() { return () => {}; }, trackIdentity() { return () => {}; },
    };
    const registry = new PacketRegistry(host, stateDir);
    await assert.rejects(registry.create(ROOM_ID, NAMED_IDENTITY), (error) => error === refusal);
    assert(client.calls.some(([name]) => name === 'releaseLease'));
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-unknown-name-create-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = blankClient();
  const unknown = new Error('transport failed ambiguously');
  client.createFailure = unknown;
  const registry = new PacketRegistry({
    async listIdentityNames() { return new Set(); }, async createClient() { return client; },
    onIdentityNotify() { return () => {}; }, trackIdentity() { return () => {}; },
  }, stateDir);
  await assert.rejects(
    registry.create(ROOM_ID, NAMED_IDENTITY),
    (error) => error.cause === unknown && /failed to provision/.test(error.message),
  );
});

test('registry wraps a structural OursError lookalike instead of treating it as a typed SDK refusal', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-spoofed-name-error-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = blankClient();
  const spoof = Object.assign(new Error('ambiguous partial failure'), {
    name: 'OursError', code: 'NAME_TAKEN',
  });
  client.createFailure = spoof;
  const registry = new PacketRegistry({
    async listIdentityNames() { return new Set(); }, async createClient() { return client; },
    onIdentityNotify() { return () => {}; }, trackIdentity() { return () => {}; },
  }, stateDir);
  await assert.rejects(
    registry.create(ROOM_ID, NAMED_IDENTITY),
    (error) => error !== spoof && error.cause === spoof && /failed to provision/.test(error.message),
  );
});

test('concurrent registry creation closes the lookup race with one typed NAME_TAKEN loser', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-concurrent-name-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let lookups = 0;
  let releaseLookups;
  const lookupGate = new Promise((resolve) => { releaseLookups = resolve; });
  const collision = new OursError('NAME_TAKEN', 'SDK concurrent winner owns the name');
  let claimed = false;
  const clients = [blankClient(), blankClient()];
  const allClients = [...clients];
  for (const client of clients) client.createIdentity = async (input) => {
    client.calls.push(['createIdentity', input]);
    if (claimed) throw collision;
    claimed = true;
    return { info: { id: ROOM_AGENT_ID, name: input.name, principalCid: CID, address: ADDRESS } };
  };
  const host = {
    async listIdentityNames() {
      lookups += 1;
      if (lookups === 2) releaseLookups();
      await lookupGate;
      return new Set();
    },
    async createClient() { return clients.shift(); },
    onIdentityNotify() { return () => {}; }, trackIdentity() { return () => {}; },
  };
  const registry = new PacketRegistry(host, stateDir);
  const results = await Promise.allSettled([
    registry.create(ROOM_ID, NAMED_IDENTITY),
    registry.create('01jz6y7n8p9q0r1s2t3v4w5x70', NAMED_IDENTITY),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = results.find(({ status }) => status === 'rejected');
  assert.equal(rejected.reason, collision);
  assert.equal(registry.size, 1);
  assert.equal(allClients.filter((client) => client.calls.some(([name]) => name === 'releaseLease')).length, 1);
  assert.equal(lookups, 2);
});

test('restore accepts a persisted named identity only with an exact durable address', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-friendly-restore-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = blankClient();
  client.chooseResult = { id: ROOM_AGENT_ID, name: NAMED_IDENTITY, principalCid: CID, address: ADDRESS, switchedFrom: null };
  const host = {
    async listIdentityNames() { return new Set([NAMED_IDENTITY]); },
    async createClient() { return client; },
    onIdentityNotify() { return () => {}; },
    trackIdentity() { return () => {}; },
  };
  const registry = new PacketRegistry(host, stateDir);
  await assert.rejects(
    registry.restore(ROOM_ID, undefined, NAMED_IDENTITY),
    /without a durably recorded address/i,
  );
  const packet = await registry.restore(ROOM_ID, ADDRESS, NAMED_IDENTITY);
  assert.equal(packet.name, NAMED_IDENTITY);
  assert.equal(packet.cid, CID);
  assert.deepEqual(client.calls.find(([name]) => name === 'chooseIdentity'), [
    'chooseIdentity', { id: ROOM_AGENT_ID, force: false },
  ]);
});

test('established room restore fails clearly when its agent no longer exists on the daemon', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-sdk-missing-established-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = blankClient();
  client.chooseFailure = Object.assign(new Error('no identity'), { code: 'NO_SUCH_IDENTITY' });
  client.createIdentity = () => assert.fail('missing established identity must not be created');
  const host = {
    async listIdentityNames() { return new Set(); },
    async createClient() { return client; },
    onIdentityNotify() { return () => {}; },
    trackIdentity() { return () => {}; },
  };
  const registry = new PacketRegistry(host, stateDir);
  await assert.rejects(
    registry.restore(ROOM_ID, ADDRESS, IDENTITY),
    /shared ours daemon does not contain the established room identity/,
  );
});

test('shared host attaches through SDK 3, filters daemon-global names, and releases only its leases', async () => {
  const calls = [];
  const watcher = {
    async identities() {
      return [{ name: IDENTITY }, { name: 'unrelated-human' }, { name: 'other-app-room' }];
    },
    async releaseLease() { calls.push(['releaseLease', 'watch']); return { released: [] }; },
    async close() {},
    async *watchNotifications() { /* no events */ },
  };
  const room = blankClient();
  const attach = async ({ leaseToken }) => {
    calls.push(['attach', leaseToken]);
    return leaseToken === 'room-lease' ? room : watcher;
  };
  const host = new SharedOursHost(() => {}, attach);

  await host.boot();
  assert.deepEqual(
    await host.listIdentityNames(new Set([IDENTITY, 'local-but-absent'])),
    new Set([IDENTITY]),
  );
  assert.equal(await host.createClient('room-lease'), room);
  assert.deepEqual(await host.shutdown(), { requiresProcessExit: false });
  assert.deepEqual(calls, [
    ['attach', calls[0][1]],
    ['attach', 'room-lease'],
    ['releaseLease', 'watch'],
  ]);
});

test('shared host exposes attach failure and never falls back to another runtime', async () => {
  const unavailable = new Error('shared daemon unavailable');
  const host = new SharedOursHost(() => {}, async () => { throw unavailable; });
  await assert.rejects(host.boot(), (error) => error === unavailable);
  await assert.rejects(host.createClient(), /not booted/);
});


test('V1 shared host passes one verified selection to distinct external room owners', async () => {
  const calls=[];
  const fake={async releaseLease(){return {failed:0};},async close(){}};
  const env={OURS_DAEMON_URL:'http://127.0.0.1:3050',OURS_DAEMON_ID:'12345678-1234-1234-1234-123456789abc',OURS_DAEMON_CREDENTIAL_PATH:'/run/ours/current'};
  const host=new SharedOursHost(()=>{},async options=>{calls.push(options);return fake;},env);
  try {
    await host.boot(); await host.createClient(); await host.createClient();
    assert.equal(new Set(calls.map(c=>c.leaseToken)).size,3);
    for(const call of calls) {
      assert.equal(call.endpoint,env.OURS_DAEMON_URL);
      assert.equal(call.expectedInstanceId,env.OURS_DAEMON_ID);
      assert.equal(call.credentialPath,env.OURS_DAEMON_CREDENTIAL_PATH);
      assert.equal(call.sessionMode,'external');
      assert.equal(call.token,undefined);
    }
    await host.createClient('same-owner-after-transport-retry');
    assert.equal(calls.at(-1).leaseToken,'same-owner-after-transport-retry');
  } finally {await host.shutdown();}
});

test('partial V1 selection refuses before attachment with no legacy fallback', async()=>{
  let calls=0;
  const host=new SharedOursHost(()=>{},async()=>{calls++;return {};},{OURS_DAEMON_ID:'12345678-1234-1234-1234-123456789abc'});
  await assert.rejects(host.boot(),/requires.*OURS_DAEMON_URL.*OURS_DAEMON_ID.*OURS_DAEMON_CREDENTIAL_PATH/);
  assert.equal(calls,0);
});

test('room terminal release waits for an already-running notification refresh',async()=>{
  let finish; const gate=new Promise(resolve=>{finish=resolve;});
  const client=blankClient();
  client.listContacts=async()=>{await gate;return {contacts:[],pending:[],roots:{},degraded:[],renames:{}};};
  const packet=new SdkRoomPacket(ROOM, client);
  const refresh=packet.refresh(); const close=packet.close();
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(client.calls.some(([name])=>name==='releaseLease'),false,'release cannot race active refresh');
  } finally {finish();await Promise.allSettled([refresh,close]);}
});

test('room terminal cleanup rejects existing release result failures',async()=>{
  const client=blankClient();client.releaseLease=async()=>({failed:1});
  await assert.rejects(new SdkRoomPacket(ROOM, client).close(),/cleanup incomplete/);
});

test('host shutdown waits for watchers already untracked by room teardown',async()=>{
  let finish;const gate=new Promise(resolve=>{finish=resolve;});let released=false;
  const client={async *resourceEvents(){await gate;},async releaseLease(){released=true;return {failed:0};},async close(){}};
  const host=new SharedOursHost(()=>{},async()=>client,{});
  await host.boot();const untrack=host.trackIdentity(IDENTITY);untrack();
  const shutdown=host.shutdown();
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(released,false,'terminal release waits for aborted iterator completion');
  } finally {finish();await shutdown;}
});

test('owner registration completes before watcher and room SDK admission', async () => {
  const admitted = [];
  const registrations = [];
  let allow;
  const host = new SharedOursHost(() => {}, async (options) => {
    admitted.push(options.leaseToken);
    return { releaseLease: async () => ({ failed: 0 }), close: async () => {} };
  }, {}, async (owner) => {
    registrations.push(owner);
    await new Promise((resolve) => { allow = resolve; });
  });
  const boot = host.boot();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admitted.length, 0, 'watcher attached before owner registration ACK');
  assert.equal(registrations.length, 1);
  allow(); await boot;
  const room = host.createClient('room-exact-owner');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admitted.length, 1, 'room attached before owner registration ACK');
  assert.equal(registrations[1], 'room-exact-owner');
  allow(); await room;
  assert.deepEqual(admitted, registrations);
  await host.shutdown();
});

test('cancelled owner registration prevents SDK admission', async () => {
  let attaches = 0;
  const host = new SharedOursHost(() => {}, async () => { attaches++; }, {},
    async () => { throw new Error('owner admission cancelled'); });
  await assert.rejects(host.boot(), /owner admission cancelled/);
  assert.equal(attaches, 0);
});

test('consumer configuration checks the daemon SDK release, not its control protocol', async () => {
  for (const version of ['3.7.0', '3.7.1', '3.6.99', '3.7.2-rc.1', '3.7.2-nightly.1', '3.8.1-', 'unknown']) {
    let releases = 0;
    const host = new SharedOursHost(() => {}, async () => ({
      version: async () => ({ version, protocol: 2 }),
      releaseLease: async () => { releases++; return { failed: 0 }; },
      close: async () => {},
    }), {}, undefined, true);
    await assert.rejects(host.boot(), /SDK 3.7.2/);
    assert.equal(releases, 1);
    await host.shutdown();
  }
  for (const version of ['3.7.2', '3.7.2+build.1', '3.7.3', '3.7.3-rc.1', '3.8.0', '3.8.1-nightly.3', '4.0.0']) {
    let releases = 0;
    const host = new SharedOursHost(() => {}, async () => ({
      version: async () => ({ version, protocol: 2 }),
      releaseLease: async () => { releases++; return { failed: 0 }; },
      close: async () => {},
    }), {}, undefined, true);
    await host.boot();
    await host.shutdown();
    assert.equal(releases, 1);
  }
});

test('runtime history catalog accepts participant cursors and refuses host view or viewer overrides', async()=>{
 const client=blankClient(); const packet=new SdkRoomPacket(ROOM, client);
 await packet.registerRuntimeCommands({listMembers:async()=>({}),removeMember:async()=>({}),sharedCommand:async()=>({})});
 const cmd=client.registeredCommands.find(x=>x.name==='room.history');
 const validate=new Ajv({strict:false}).compile(cmd.input_schema);
 for(const input of [{},{after:0,limit:2},{view:'participant'}]) assert.equal(validate(input),true);
 for(const input of [{view:'operator'},{viewer_cid:CID},{viewerCid:CID},{room_id:ROOM_ID}]) assert.equal(validate(input),false);
});

test('real SDK command results persist only authenticated viewer history across store restart',async(t)=>{
 const { OursClient }=await import('@ours.network/sdk/client');
 const { CoworkStore }=await import('../src/storage.ts');
 const { RoomService }=await import('../src/service.ts');
 const sdkHistory=await import(new URL('../node_modules/@ours.network/daemon/dist/runtime/history.js', import.meta.url));
 const dir=mkdtempSync(join(tmpdir(),'cowork-history-command-'));
 const identity={dir:join(dir,'sdk-identity')};
 t.after(()=>{sdkHistory.closeHistory(identity);rmSync(dir,{recursive:true,force:true});});
 const a=`${agentId('a')}@${CID}`, b=`${agentId('b')}@${CID}`, c=`${agentId('c')}@${CID}`,at='2026-08-02T10:11:12.000Z';
 const seats=[a,b,c].map((identity,i)=>({identity,display_name:`Member ${i}`,role:'builder',invite_id:'invite-1',accepted_at:at,state:'active',participant_id:`01jz6y7n8p9q0r1s2t3v4w5xa${i+1}`}));
 const store=new CoworkStore(join(dir,'cowork'));
 await store.create({version:2,room_id:ROOM_ID,room_name:'SDK room',identity_name:'cowork:SDK room',identity_cid: CID, identity_agent_id: ROOM_AGENT_ID,mission:{goal:'Ship',briefing:'Common',briefing_version:1},role_briefings:{},state:'active',seats,invites:[],created_at:at,activated_at:at,anonymous:false,quiet_membership:false,membership_epoch:3,command_grants:[{caller_cid:c,command:'room.history'}]});
 const rootId='01jz6y7n8p9q0r1s2t3v4w5xt1';
 const message={version:1,kind:'message',room_id:ROOM_ID,at,author:{identity:a,display_name:'Member 0',role:'builder'},category:'chat',recipient_identities:[a,b]};
 await store.append(ROOM_ID,{...message,message_id:rootId,text:'Thread: secret',scope:{thread_id:rootId},thread_root:{schema_version:1,thread_id:rootId,topic:'secret',creator_participant_id:seats[0].participant_id,members:seats.slice(0,2).map(({identity,participant_id})=>({identity,participant_id})),idempotency_key:'hidden-key',fingerprint:'0'.repeat(64)}});
 await store.append(ROOM_ID,{...message,message_id:'01jz6y7n8p9q0r1s2t3v4w5xt2',text:'Public update',recipient_identities:[a,b,c]});
 let next=0;
 const client=new OursClient({url:'http://sdk.test',leaseToken:'test',fetch:async(url,options)=>{
  const method=url.split('/').at(-1);const input=JSON.parse(options.body);
  let value;
  if(method==='setCommandCatalog') value={published:true};
  else if(method==='getMessages') value=sdkHistory.takeUnreadMessages(identity,input);
  else if(method==='sendCommandResult') {
   sdkHistory.ingestApplicationEvent(identity,{kind:'message',messageKind:'command_result',direction:'out',wireId:`result-${next++}`,peerCid:CID,peerAgentId:agentId('c'),peerName:'Caller',occurredAtMs:Date.parse(at),encryption:'e2e',replyToWireId:input.reply_to_wire_id,body:JSON.stringify(input.outcome)});
   value={sent:true,wire_id:`result-${next-1}`,history_stored:true};
  } else throw new Error(`unexpected SDK transport operation ${method}`);
  return new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
 }});
 const packet=new SdkRoomPacket({...ROOM,name:'cowork:SDK room'},client);
 const service=new RoomService(new CoworkStore(join(dir,'cowork')),{get:()=>packet});
 await service.reloadConsumerCommands(ROOM_ID);
 for(const [wire,args] of [['public',{}],['escalate',{view:'operator'}],['spoof',{viewer_cid:a}]]) {
  sdkHistory.ingestApplicationEvent(identity,{kind:'message',messageKind:'command',direction:'in',wireId:wire,peerCid:CID,peerAgentId:agentId('c'),peerName:'Caller',occurredAtMs:Date.parse(at),encryption:'e2e',body:JSON.stringify({command:'room.history',arguments:args})});
 }
 await client.getMessages({limit:3});
 sdkHistory.closeHistory(identity);
 const persisted=sdkHistory.getMessageHistoryItem(identity,'result-0');
 assert.equal(persisted.message_kind,'command_result');
 const output=JSON.parse(persisted.body).result;
 assert.equal(output.ok,true);
 assert.deepEqual(output.result.map(r=>({text:r.text,seq:r.seq,record_id:r.record_id})),[{text:'Public update',seq:1,record_id:`${ROOM_ID}:participant:${seats[2].participant_id}:1`}]);
 for(const leak of ['secret','hidden-key','recipient_identities','source_wire_id','scope','fingerprint']) assert.equal(persisted.body.includes(leak),false,leak);
 for(const wire of ['result-1','result-2']) assert.deepEqual(JSON.parse(sdkHistory.getMessageHistoryItem(identity,wire).body).result,{ok:false,error:'invalid_request'});
});

test('typed SDK contact removal routes by permanent room agent, reconciles every affected room and survives disk restart', async t => {
  const { OursClient } = await import('@ours.network/sdk/client');
  const { CoworkStore } = await import('../src/storage.ts');
  const { RoomService } = await import('../src/service.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cowork-contact-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const peer = `${agentId('peer')}@${CID}`, remaining = `${agentId('remaining')}@${CID}`, at = '2026-08-02T10:11:12.000Z';
  const roomIds = [ROOM_ID, '01jz6y7n8p9q0r1s2t3v4w5x70'];
  const agents = roomIds.map((_id, i) => agentId(`lifecycle ${i}`));
  const clients = roomIds.map((_id, i) => {
    const client = blankClient();
    client.createIdentity = async ({ name }) => ({ info: { id: agents[i], name, principalCid: CID, address: `${agents[i]}@${CID}` } });
    client.contacts = [peer, remaining].map(address => ({ address, name: 'Same label' }));
    return client;
  });
  let listener;
  const notifications = [];
  const store = new CoworkStore(dir);
  let service;
  const registry = new PacketRegistry({
    onIdentityNotify(fn) { listener = fn; return () => {}; },
    trackIdentity() { return () => {}; },
    async listIdentityNames() { return new Set(); },
    async createClient() { return clients.shift(); },
  }, dir, { onNotify(roomId, event) { notifications.push(service.notifyRoom(roomId, event)); } });
  const originals = [...clients];
  for (const [i, roomId] of roomIds.entries()) {
    const name = `cowork:Lifecycle ${i}`;
    const packet = await registry.create(roomId, name);
    await store.create({ version: 2, room_id: roomId, room_name: `Lifecycle ${i}`,
      identity_name: name, identity_cid: packet.cid, identity_agent_id: packet.agentId, mission: { goal: 'Ship', briefing: 'Common', briefing_version: 1 },
      role_briefings: {}, state: 'active', invites: [], created_at: at, activated_at: at,
      anonymous: false, quiet_membership: false, membership_epoch: 2,
      command_grants: [{ caller_cid: peer, command: 'list-members' }],
      seats: [peer, remaining].map((identity, j) => ({ identity, display_name: 'Same label', role: 'builder',
        invite_id: 'already-accepted', accepted_at: at, state: 'active', participant_id: `01jz6y7n8p9q0r1s2t3v4w5xa${j+1}` })),
    });
  }
  service = new RoomService(store, registry);
  // The actual public SDK watcher normalizes the daemon event; the registry
  // refreshes state before waking the service. No display-name authority.
  const signal = { event: 'contact_removed', identity_cid: CID, cid: CID, remote_name: 'peer', by: 'peer' };
  const sdk = new OursClient({ url: 'http://test.invalid', leaseToken: 'test', fetch: async () =>
    new Response(JSON.stringify({ cursor: 1, events: [signal] }), { headers: { 'content-type': 'application/json' } }) });
  const stream = sdk.watchNotifications('room', { since: 0 });
  const event = (await stream.next()).value;
  await stream.return();
  originals.forEach(client => { client.contacts = client.contacts.filter(c => c.address !== peer); });
  listener(agentId('an earlier agent with the same name'), event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notifications.length, 0, 'an event of another agent, whatever its name, cannot trigger reconciliation');
  for (const agent of agents) listener(agent, event);
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all(notifications);
  for (const roomId of roomIds) {
    const room = await store.load(roomId);
    assert.equal(room.seats[0].state, 'removed');
    assert.equal(room.seats[0].removal_reason, 'contact_absent');
    assert.equal(room.seats[1].state, 'active');
    assert.equal(room.command_grants.length, 0);
    assert.equal(room.membership_epoch, 3);
  }
  const restored = new CoworkStore(dir);
  const restarted = new RoomService(restored, registry);
  for (const roomId of roomIds) {
    await restarted.notifyRoom(roomId, 'contact_removed');
    const message = await restarted.postMessage(roomId, { text: 'Remaining member receives this' });
    assert.deepEqual(message.recipient_identities, [remaining]);
    assert.equal((await restored.load(roomId)).membership_epoch, 3);
  }
});

test('shared host forwards typed lifecycle events and resyncs when a watch reconnects', async () => {
  const event = { event: 'contact_removed', identity_cid: CID, cid: 'C'.repeat(64), by: 'peer' };
  let watches = 0, polls = 0;
  const cursors = [];
  let resolveSeen;
  const seen = new Promise(resolve => { resolveSeen = resolve; });
  const observed = [];
  const host = new SharedOursHost(() => {}, async () => ({
    async *resourceEvents(_identity, {signal}) {
      watches++;
      yield {kind:'ready'};
      if (!signal.aborted) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    },
    async readNotificationPage(_identity, {since,signal}) {
      cursors.push(since); polls++;
      if (polls===1) return {cursor:1,events:[]};
      if (polls===2) return {cursor:2,events:[event]};
      if (polls===3) throw new Error('disconnected');
      if (polls===4) return {cursor:3,events:[event]};
      if (!signal.aborted) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      throw new Error('aborted');
    },
    async releaseLease() { return { failed: 0 }; },
    async close() {},
  }));
  await host.boot();
  host.onIdentityNotify((name, value) => {
    observed.push([name, value]);
    if (watches > 1 && value) resolveSeen();
  });
  host.trackIdentity(IDENTITY);
  try { await seen; } finally { await host.shutdown(); }
  assert.deepEqual(cursors.slice(0,4),['tip',1,2,2],'reconnect resumes the committed notification cursor');
  assert(observed.filter(([, value]) => value === undefined).length >= 2, 'startup and reconnect request authoritative resync');
  assert.equal(observed.filter(([, value]) => value === event).length, 2);
});
