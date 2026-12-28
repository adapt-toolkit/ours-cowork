import { ROOM_AGENT_ID, fixtureAddress } from '../tests/fixtures/principal.mjs';
import { describe, expect, it } from 'vitest';

import {
  isHistoryDto,
  isParticipantListDto,
  isRoomDto,
  isRoomListDto,
  type CommunicationRecordDto,
  type FileRecordDto,
  type MessageRecordDto,
  type RoomDto,
  type RoomInviteDto,
} from '../web/src/api/types';
import { CommunicationRecordSchema, RoomSchema } from '../src/contracts';
import {
  groupFiles,
  mergeRecords,
  newestRows,
  projectChat,
  projectEvents,
  projectFiles,
  roomCapabilities,
  showEarlierCount,
  unmetInviteCount,
} from '../web/src/state/roomModel';

const AT = '2026-08-03T00:00:00.000Z';
const ROOM_ID = '01jz6y7n8p9q0r1s2t3v4w5x70';
const MESSAGE_ID = '01jz6y7n8p9q0r1s2t3v4w5x71';
const CALLER_ADDRESS = fixtureAddress('alice', 'A'.repeat(64));

function message(seq: number, overrides: Partial<MessageRecordDto> = {}): MessageRecordDto {
  return {
    version: 1,
    room_id: ROOM_ID,
    seq,
    record_id: `${ROOM_ID}:${seq}`,
    at: AT,
    kind: 'message',
    message_id: MESSAGE_ID,
    author: { identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder' },
    category: 'chat',
    text: `message ${seq}`,
    recipient_identities: [fixtureAddress('alice', '1'.repeat(64))],
    ...overrides,
  };
}

function event(seq: number): CommunicationRecordDto {
  return {
    version: 1,
    room_id: ROOM_ID,
    seq,
    record_id: `${ROOM_ID}:${seq}`,
    at: AT,
    kind: 'relay_intent',
    message_id: MESSAGE_ID,
    recipient_identity: fixtureAddress('alice'),
  };
}

function file(seq: number, overrides: Partial<FileRecordDto> = {}): FileRecordDto {
  return {
    version: 1,
    room_id: ROOM_ID,
    seq,
    record_id: `${ROOM_ID}:${seq}`,
    at: AT,
    kind: 'file',
    file_id: MESSAGE_ID,
    author: { identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder' },
    filename: 'evidence.bin',
    mime: 'application/octet-stream',
    size: 4,
    sha256: '0'.repeat(64),
    data_base64: 'AAEC/w==',
    recipient_identities: [fixtureAddress('bob')],
    source_file_id: 7,
    source_wire_id: 'wire-file-7',
    ...overrides,
  };
}

function invite(overrides: Partial<RoomInviteDto> = {}): RoomInviteDto {
  return {
    invite_id: 'invite-1',
    mode: 'public',
    role: 'builder',
    min_accepts: 2,
    accepted_cids: [],
    state: 'live',
    created_at: AT,
    ...overrides,
  };
}

function room(overrides: Partial<RoomDto> = {}): RoomDto {
  return {
    version: 1,
    room_id: ROOM_ID,
    room_name: 'Operations',
    identity_name: 'cowork-room-operations',
    identity_cid: '1'.repeat(64), identity_agent_id: ROOM_AGENT_ID,
    mission: { goal: 'Ship it', briefing: 'Build carefully' },
    state: 'active',
    invites: [],
    seats: [],
    created_at: AT,
    ...overrides,
  };
}

describe('room DTO guards', () => {
  it('accepts the exact RoomSchema v2 shape returned by the shipped daemon', () => {
    const daemonRoom = RoomSchema.parse({
      version: 2,
      room_id: ROOM_ID,
      identity_name: `cowork-room-${ROOM_ID}`,
      identity_cid: '1'.repeat(64), identity_agent_id: ROOM_AGENT_ID,
      mission: { goal: 'Ship it', briefing: 'Build carefully', briefing_version: 1 },
      role_briefings: { reviewer: { text: 'Review carefully', version: 2, updated_at: AT } },
      anonymous: false,
      quiet_membership: false,
      membership_epoch: 0,
      state: 'active',
      invites: [],
      seats: [{
        identity: CALLER_ADDRESS, display_name: 'Alice', role: 'builder', invite_id: 'invite-1',
        accepted_at: AT, participant_id: '01jz6y7n8p9q0r1s2t3v4w5x72', state: 'active',
      }],
      created_at: AT,
      activated_at: AT,
    });

    expect(daemonRoom.version).toBe(2);
    expect(isRoomDto(daemonRoom)).toBe(true);
    expect(isRoomListDto([daemonRoom])).toBe(true);
    expect(isParticipantListDto(daemonRoom.seats)).toBe(true);
    const removedSeat = {
      ...daemonRoom.seats[0]!, state: 'removed', removed_at: AT,
      removed_epoch: 1, removal_reason: 'contact_absent',
    };
    const reconciledRoom = { ...daemonRoom, membership_epoch: 1, seats: [removedSeat] };
    expect(isRoomDto(reconciledRoom)).toBe(true);
    expect(isRoomListDto([reconciledRoom])).toBe(true);
    expect(isParticipantListDto([removedSeat])).toBe(true);
    expect(isParticipantListDto([{ ...removedSeat, removal_reason: 'unknown' }])).toBe(false);
    expect(isParticipantListDto([{ ...daemonRoom.seats[0]!, removal_reason: 'contact_absent' }])).toBe(false);
    expect(isRoomDto({ ...daemonRoom, role_briefings: undefined })).toBe(false);
    // rest_roles is part of the v2 room the daemon returns, and the guard is
    // exact-key: an unlisted field is rejected, so a new one must be listed.
    expect(daemonRoom.rest_roles).toEqual([]);
    expect(isRoomDto({ ...daemonRoom, rest_roles: ['Reviewer'] })).toBe(true);
    expect(isRoomDto({ ...daemonRoom, rest_roles: undefined })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, rest_roles: 'Reviewer' })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, rest_roles: [''] })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, rest_roles: ['room'] })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, rest_roles: ['Reviewer', 'Reviewer'] })).toBe(false);
    expect(daemonRoom.command_grants).toEqual([]);
    expect(daemonRoom.role_command_grants).toEqual([]);
    expect(isRoomDto({
      ...daemonRoom,
      role_command_grants: [{ role: 'builder', commands: ['list-members', 'remove-member'] }],
    })).toBe(true);
    expect(isRoomDto({ ...daemonRoom, role_command_grants: undefined })).toBe(false);
    expect(isRoomDto({
      ...daemonRoom,
      role_command_grants: [{ role: 'builder', commands: ['list-members', 'list-members'] }],
    })).toBe(false);
    const grantedRoom = {
      ...daemonRoom,
      command_grants: [{ caller_cid: CALLER_ADDRESS, command: 'list-members' }],
    } as const;
    expect(isRoomDto(grantedRoom)).toBe(true);
    expect(isRoomDto({ ...daemonRoom, command_grants: undefined })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, command_grants: [{ caller_cid: CALLER_ADDRESS, command: 'unknown' }] })).toBe(false);
    expect(isRoomDto({ ...daemonRoom, command_grants: [{ caller_cid: CALLER_ADDRESS.toLowerCase(), command: 'list-members' }] })).toBe(false);
    expect(isRoomDto({
      ...grantedRoom,
      command_grants: [grantedRoom.command_grants[0], grantedRoom.command_grants[0]],
    })).toBe(false);
    expect(isRoomDto({
      ...daemonRoom,
      command_grants: [{ caller_cid: fixtureAddress('B'), command: 'list-members' }],
    })).toBe(false);
    expect(isRoomDto({
      ...grantedRoom,
      seats: [{ ...grantedRoom.seats[0]!, state: 'removed', removed_at: AT, removed_epoch: 0 }],
    })).toBe(false);

    const externalPending = RoomSchema.parse({
      ...daemonRoom,
      state: 'provisioning',
      activated_at: undefined,
      membership_epoch: 0,
      seats: [{
        ...daemonRoom.seats[0]!,
        state: 'pending',
        accepted_at: undefined,
        requested_at: AT,
        invite_sha256: 'a'.repeat(64),
      }],
    });
    expect(isRoomDto(externalPending)).toBe(true);
    expect(isParticipantListDto(externalPending.seats)).toBe(true);

    const externalActive = RoomSchema.parse({
      ...daemonRoom,
      membership_epoch: 1,
      seats: [{
        ...daemonRoom.seats[0]!,
        requested_at: AT,
        invite_sha256: 'a'.repeat(64),
      }],
    });
    expect(isRoomDto(externalActive)).toBe(true);
    expect(isRoomListDto([externalPending, externalActive])).toBe(true);

    const externalCancelled = RoomSchema.parse({
      ...externalPending,
      seats: [{
        ...externalPending.seats[0]!,
        state: 'removed',
        removed_at: AT,
        removed_epoch: 0,
      }],
    });
    expect(isRoomDto(externalCancelled)).toBe(true);
    expect(isParticipantListDto(externalCancelled.seats)).toBe(true);
  });

  it('validates only browser-facing room, participant, and history shapes', () => {
    const validRoom = room({
      seats: [{
        identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder',
        invite_id: 'invite-1', accepted_at: AT,
      }],
      invites: [invite()],
    });

    expect(isRoomDto(validRoom)).toBe(true);
    expect(isRoomListDto([validRoom])).toBe(true);
    expect(isParticipantListDto(validRoom.seats)).toBe(true);
    expect(isParticipantListDto([validRoom.seats[0]!, { ...validRoom.seats[0]!, display_name: 'Duplicate' }])).toBe(false);
    expect(isHistoryDto([message(1), event(2), file(3)])).toBe(true);
    expect(isRoomDto({ ...validRoom, mission: { goal: 42, briefing: 'no' } })).toBe(false);
    expect(isHistoryDto([{ ...message(1), seq: '1' }])).toBe(false);
  });

  it('faithfully accepts current daemon briefing and membership record contracts', () => {
    const participantId = '01jz6y7n8p9q0r1s2t3v4w5x72';
    const records = [
      CommunicationRecordSchema.parse(message(1, {
        category: 'briefing', briefing_version: 2, text: 'Current common briefing',
      })),
      CommunicationRecordSchema.parse(message(2, {
        author_alias: { participant_id: participantId, alias: 'reviewer #1' },
        category: 'role_briefing', briefing_role: 'reviewer', briefing_version: 3,
        text: 'Current role briefing',
      })),
      CommunicationRecordSchema.parse(message(3, {
        category: 'membership',
        membership: { action: 'remove', alias: 'reviewer #1', role: 'reviewer', epoch: 4 },
        text: 'Membership changed',
      })),
      CommunicationRecordSchema.parse({
        version: 1, room_id: ROOM_ID, seq: 4, record_id: `${ROOM_ID}:4`, at: AT,
        kind: 'membership_intent', action: 'remove', participant_id: participantId,
        recipient_identity: fixtureAddress('alice'), role: 'reviewer', alias: 'reviewer #1', epoch: 4, notify: true,
      }),
      CommunicationRecordSchema.parse({
        version: 1, room_id: ROOM_ID, seq: 5, record_id: `${ROOM_ID}:5`, at: AT,
        kind: 'membership_result', intent_record_id: `${ROOM_ID}:4`, participant_id: participantId,
        status: 'queued', notified: true, key_material_retained: true,
      }),
    ];

    expect(isHistoryDto(records)).toBe(true);
  });

  it('accepts every daemon reply-reference field on messages and files with strict nested parity', () => {
    const participantId = '01jz6y7n8p9q0r1s2t3v4w5x72';
    const reply = { wire_id: 'DB86B3C77C1E0C425269204C158245940AB863E26F6F965F0168116B81260F58', sentence: 2 };
    const daemonRecords = [
      CommunicationRecordSchema.parse(message(1, {
        author_alias: { participant_id: participantId, alias: 'builder #1' },
        source_msg_id: 7,
        source_wire_id: 'wire-message-7',
        source_reply_to: reply,
      })),
      CommunicationRecordSchema.parse(file(2, {
        author_alias: { participant_id: participantId, alias: 'builder #1' },
        sha256: '3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56',
        source_reply_to: { wire_id: reply.wire_id },
      })),
    ];

    expect(isHistoryDto(daemonRecords)).toBe(true);
    for (const source_reply_to of [
      null,
      'wire-parent',
      { wire_id: 42 },
      { wire_id: '' },
      { wire_id: reply.wire_id, sentence: 0 },
      { wire_id: reply.wire_id, sentence: '2' },
      { wire_id: reply.wire_id, sentence: 1.5 },
      { wire_id: reply.wire_id, sentence: Number.MAX_SAFE_INTEGER + 1 },
      { wire_id: reply.wire_id, extra: true },
    ]) {
      expect(isHistoryDto([{ ...daemonRecords[0], source_reply_to }])).toBe(false);
      expect(isHistoryDto([{ ...daemonRecords[1], source_reply_to }])).toBe(false);
    }
  });

  it('preserves the daemon category-field and membership delivery invariants', () => {
    const participantId = '01jz6y7n8p9q0r1s2t3v4w5x72';
    const briefing = message(1, { category: 'briefing', briefing_version: 2 });
    const roleBriefing = message(2, {
      category: 'role_briefing', briefing_role: 'reviewer', briefing_version: 3,
    });
    const membership = message(3, {
      category: 'membership', membership: { action: 'remove', epoch: 4 },
    });
    const membershipIntent = {
      version: 1, room_id: ROOM_ID, seq: 4, record_id: `${ROOM_ID}:4`, at: AT,
      kind: 'membership_intent', action: 'remove', participant_id: participantId,
      recipient_identity: fixtureAddress('alice'), role: 'reviewer', epoch: 4, notify: true,
    };
    const membershipResult = {
      version: 1, room_id: ROOM_ID, seq: 5, record_id: `${ROOM_ID}:5`, at: AT,
      kind: 'membership_result', intent_record_id: `${ROOM_ID}:4`, participant_id: participantId,
      status: 'queued', notified: true, key_material_retained: true,
    };

    for (const invalid of [
      { ...briefing, briefing_role: 'reviewer' },
      { ...briefing, briefing_version: 0 },
      { ...roleBriefing, briefing_role: undefined },
      { ...roleBriefing, briefing_version: undefined },
      { ...message(6), briefing_version: 1 },
      { ...membership, membership: undefined },
      { ...membership, briefing_version: 1 },
      { ...membership, membership: { action: 'remove', epoch: -1 } },
      { ...membershipIntent, epoch: 0 },
      { ...membershipIntent, alias: '' },
      { ...membershipResult, status: 'skipped_removed' },
      { ...membershipResult, uncertain_after_restart: false },
    ]) expect(isHistoryDto([invalid])).toBe(false);
  });

  it('strictly mirrors archive record keys, identifiers, timestamps, record IDs, and union fields', () => {
    const valid = message(1);
    expect(isHistoryDto([valid])).toBe(true);
    for (const invalid of [
      { ...valid, extra: true },
      { ...valid, room_id: 'room-1', record_id: 'room-1:1' },
      { ...valid, message_id: 'message-1' },
      { ...valid, at: '2026-08-03' },
      { ...valid, record_id: `${ROOM_ID}:2` },
      { ...valid, author: { ...valid.author, extra: true } },
      { ...valid, recipient_identities: [fixtureAddress('a'), fixtureAddress('a')] },
      { ...valid, source_msg_id: -1 },
      { ...valid, source_wire_id: '' },
      { ...event(2), notified: true },
      {
        version: 1, room_id: ROOM_ID, seq: 2, record_id: `${ROOM_ID}:2`, at: AT,
        kind: 'close_notice_result', intent_record_id: 'intent-2', recipient_identity: fixtureAddress('a'),
        status: 'skipped_removed', notified: false, key_material_retained: true,
      },
    ]) expect(isHistoryDto([invalid])).toBe(false);

    expect(isHistoryDto([{
      version: 1, room_id: ROOM_ID, seq: 2, record_id: `${ROOM_ID}:2`, at: AT,
      kind: 'close_notice_result', intent_record_id: 'intent-2', recipient_identity: fixtureAddress('a'),
      status: 'queued', notified: false, key_material_retained: true, uncertain_after_restart: true,
    }])).toBe(true);

    const validFile = file(3, {
      author_alias: { participant_id: '01jz6y7n8p9q0r1s2t3v4w5x72', alias: 'builder #1' },
    });
    expect(isHistoryDto([
      validFile,
      { ...event(4), message_id: undefined, file_id: MESSAGE_ID },
      {
        version: 1, room_id: ROOM_ID, seq: 5, record_id: `${ROOM_ID}:5`, at: AT,
        kind: 'relay_result', intent_record_id: `${ROOM_ID}:4`, file_id: MESSAGE_ID,
        recipient_identity: fixtureAddress('bob'), status: 'skipped_removed', metadata_wire_id: 'wire-meta',
      },
    ])).toBe(true);
    for (const invalid of [
      { ...validFile, filename: '../secret' },
      { ...validFile, size: 3 },
      { ...validFile, data_base64: 'AAEC/w=' },
      { ...validFile, sha256: 'A'.repeat(64) },
      { ...validFile, author_alias: { participant_id: 'not-a-participant', alias: 'builder #1' } },
      { ...event(4), file_id: MESSAGE_ID },
      { ...event(4), message_id: undefined },
    ]) expect(isHistoryDto([invalid])).toBe(false);
  });

  it('rejects adversarial room descriptors that violate native shape and durable invariants', () => {
    const source = invite({ invite_id: 'invite-source', state: 'replacement_required' });
    const pending = invite({
      invite_id: 'invite-new', state: 'receipt_pending', recovery_of: source.invite_id,
      recovery_confirmed: false, accepted_cids: [],
    });
    const valid = room({
      invites: [source, pending],
      seats: [{ identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder', invite_id: source.invite_id, accepted_at: AT }],
    });
    expect(isRoomDto(valid)).toBe(true);
    expect(isRoomDto({ ...valid, command_grants: [] })).toBe(false);
    expect(isRoomDto(room({ room_name: 'Café launch 🤖' }))).toBe(true);

    const invalid = [
      { ...valid, extra: true },
      { ...valid, room_name: undefined },
      { ...valid, room_name: '  Operations  ' },
      { ...valid, room_name: 'Cafe\u0301' },
      { ...valid, room_name: 'hidden\u200bname' },
      { ...valid, room_name: 'a'.repeat(65) },
      { ...valid, room_id: 'room-1' },
      { ...valid, created_at: '2026-02-29T00:00:00Z' },
      { ...valid, activated_at: 'not-a-time' },
      { ...valid, closed_at: '' },
      { ...valid, status: '' },
      { ...valid, mission: { ...valid.mission, extra: true } },
      { ...valid, mission: { ...valid.mission, goal: '' } },
      { ...valid, mission: { ...valid.mission, briefing: '🤖'.repeat(65_537) } },
      { ...valid, seats: [{ ...valid.seats[0]!, extra: true }] },
      { ...valid, seats: [{ ...valid.seats[0]!, accepted_at: '2026-08-03' }] },
      { ...valid, seats: [{ ...valid.seats[0]!, role: '' }] },
      { ...valid, seats: [valid.seats[0]!, { ...valid.seats[0]!, display_name: 'Duplicate' }] },
      { ...valid, invites: [{ ...source, blob: 'must never be durable' }, pending] },
      { ...valid, invites: [{ ...source, extra: true }, pending] },
      { ...valid, invites: [{ ...source, role: '' }, pending] },
      { ...valid, invites: [{ ...source, accepted_cids: [fixtureAddress('a'), fixtureAddress('a')] }, pending] },
      { ...valid, invites: [{ ...source, mode: 'one_time', min_accepts: 2 }, pending] },
      { ...valid, invites: [source, { ...pending, recovery_confirmed: undefined }] },
      { ...valid, invites: [source, { ...pending, accepted_cids: [fixtureAddress('a')] }] },
      { ...valid, invites: [{ ...source, state: 'live' }, pending] },
      { ...valid, invites: [source, { ...pending, role: 'different' }] },
      { ...valid, invites: [source, pending, { ...pending, invite_id: 'invite-another' }] },
      { ...valid, invites: [source, { ...pending, recovery_of: pending.invite_id }] },
      { ...valid, invites: [source, { ...source }] },
      { ...valid, invites: [
        { ...source, invite_id: 'cycle-a', state: 'revoked', recovery_of: 'cycle-b', recovery_confirmed: true },
        { ...source, invite_id: 'cycle-b', state: 'revoked', recovery_of: 'cycle-a', recovery_confirmed: true },
      ] },
      room({ identity_cid: '', identity_agent_id: '', status: 'packet_pending', identity_name: 'wrong' }),
      room({ identity_cid: '', identity_agent_id: '', status: 'packet_pending', invites: [invite()] }),
      room({ status: 'packet_pending' }),
    ];
    for (const descriptor of invalid) expect(isRoomDto(descriptor)).toBe(false);

    expect(isRoomDto(room({
      identity_cid: '', identity_agent_id: '', identity_name: `cowork-room-${ROOM_ID}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(false);
    expect(isRoomDto(room({
      identity_cid: '', identity_agent_id: '', identity_name: 'cowork:Operations', status: 'packet_pending', state: 'provisioning',
    }))).toBe(true);
    const longName = '🤖'.repeat(64);
    expect(isRoomDto(room({
      room_name: longName,
      identity_cid: '', identity_agent_id: '', identity_name: `cowork:${'🤖'.repeat(57)}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(true);
    expect(isRoomDto(room({
      room_name: longName,
      identity_cid: '', identity_agent_id: '', identity_name: `cowork:${longName}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(false);
    expect(isRoomDto(room({
      identity_cid: '', identity_agent_id: '', identity_name: `ours-cowork-${ROOM_ID}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(false);
    expect(isRoomDto(room({
      identity_cid: '', identity_agent_id: '', identity_name: `ours-cowork-operations-${ROOM_ID}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(false);
    expect(isRoomDto(room({
      identity_cid: '', identity_agent_id: '', identity_name: `ours-cowork-Bad_Slug-${ROOM_ID}`, status: 'packet_pending', state: 'provisioning',
    }))).toBe(false);
  });
});

describe('history model', () => {
  it('orders and deduplicates by numeric sequence, with incoming records authoritative', () => {
    const merged = mergeRecords(
      [message(10), message(2), message(1)],
      [message(2, { text: 'replacement' }), event(3)],
    );

    expect(merged.map((record) => record.seq)).toEqual([1, 2, 3, 10]);
    expect((merged[1] as MessageRecordDto).text).toBe('replacement');
  });

  it('projects messages and files by numeric seq while rendering briefings separately', () => {
    const rows = projectChat([
      message(3, {
        author: { identity: '1'.repeat(64), display_name: 'Room', role: 'room' },
        text: 'Room update',
      }),
      message(1, { category: 'briefing', text: 'Mission briefing' }),
      message(2, { text: 'Participant update' }),
      file(4, { filename: 'evidence.bin' }),
      event(5),
    ]);

    expect(rows).toEqual([
      expect.objectContaining({ type: 'briefing', seq: 1, text: 'Mission briefing' }),
      expect.objectContaining({ type: 'message', seq: 2, speaker: 'participant', text: 'Participant update' }),
      expect.objectContaining({ type: 'message', seq: 3, speaker: 'room', text: 'Room update' }),
      expect.objectContaining({ type: 'file', seq: 4, filename: 'evidence.bin' }),
    ]);
  });

  it('keeps relay records out of communication and file rows out of operational events', () => {
    const records = [event(2), message(1), file(3), event(4)];

    expect(projectChat(records).map((row) => row.seq)).toEqual([1, 3]);
    expect(projectEvents(records).map((row) => row.seq)).toEqual([2, 4]);
    expect(projectChat(records)[1]).toEqual({
      type: 'file', seq: 3, recordId: `${ROOM_ID}:3`, fileId: MESSAGE_ID, at: AT,
      author: { identity: fixtureAddress('alice'), display_name: 'Alice', role: 'builder' },
      filename: 'evidence.bin', mime: 'application/octet-stream', size: 4,
      sha256: '0'.repeat(64), dataBase64: 'AAEC/w==',
    });
  });

  it('groups exact raw filenames, labels versions only by seq, retains duplicate bytes, and excludes other rooms', () => {
    const otherRoom = '01jz6y7n8p9q0r1s2t3v4w5x79';
    const records: CommunicationRecordDto[] = [
      file(1, { filename: 'report', file_id: '01jz6y7n8p9q0r1s2t3v4w5x71' }),
      file(2, { filename: 'Report', file_id: '01jz6y7n8p9q0r1s2t3v4w5x72' }),
      file(3, { filename: 'é', file_id: '01jz6y7n8p9q0r1s2t3v4w5x73' }),
      file(4, { filename: 'e\u0301', file_id: '01jz6y7n8p9q0r1s2t3v4w5x74' }),
      file(5, { filename: 'report ', file_id: '01jz6y7n8p9q0r1s2t3v4w5x75' }),
      file(6, { filename: 'report', file_id: '01jz6y7n8p9q0r1s2t3v4w5x76' }),
      file(9, { filename: 'report', file_id: '01jz6y7n8p9q0r1s2t3v4w5x77' }),
      file(10, { room_id: otherRoom, record_id: `${otherRoom}:10`, filename: 'foreign', file_id: '01jz6y7n8p9q0r1s2t3v4w5x78' }),
    ];

    expect(projectFiles(records, ROOM_ID).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 9]);
    const groups = groupFiles(records, ROOM_ID);
    expect(groups.map((group) => group.filename)).toEqual(['report', 'report ', 'e\u0301', 'é', 'Report']);
    expect(groups[0]?.versions.map((version) => [version.seq, version.version, version.sha256])).toEqual([
      [9, 3, '0'.repeat(64)],
      [6, 2, '0'.repeat(64)],
      [1, 1, '0'.repeat(64)],
    ]);
  });

  it('mounts the newest 500 rows and expands earlier rows in 500-row increments', () => {
    const rows = Array.from({ length: 1_200 }, (_, index) => event(index + 1));

    expect(newestRows(rows).map((row) => row.seq)).toEqual(
      Array.from({ length: 500 }, (_, index) => index + 701),
    );
    expect(showEarlierCount(500, rows.length)).toBe(1_000);
    expect(showEarlierCount(1_000, rows.length)).toBe(1_200);
    expect(newestRows(rows, 1_000)[0]?.seq).toBe(201);
  });
});

describe('room lifecycle model', () => {
  it('defines exact capabilities for all four states and disables mutations when disconnected', () => {
    expect(roomCapabilities('provisioning')).toEqual({
      canEditSettings: true, canCreateInvite: true, canRevokeInvite: true,
      canRecoverInvite: true, canMessage: false, canClose: true, canDelete: false,
    });
    expect(roomCapabilities('active')).toEqual({
      canEditSettings: true, canCreateInvite: true, canRevokeInvite: true,
      canRecoverInvite: true, canMessage: true, canClose: true, canDelete: false,
    });
    expect(roomCapabilities('closing')).toEqual({
      canEditSettings: false, canCreateInvite: false, canRevokeInvite: false,
      canRecoverInvite: false, canMessage: false, canClose: false, canDelete: false,
    });
    expect(roomCapabilities('closed')).toEqual({
      canEditSettings: false, canCreateInvite: false, canRevokeInvite: false,
      canRecoverInvite: false, canMessage: false, canClose: false, canDelete: true,
    });
    expect(Object.values(roomCapabilities('active', false)).every((value) => value === false)).toBe(true);
  });

  it('sums unmet non-revoked invite requirements without going negative', () => {
    const target = room({
      invites: [
        invite({ invite_id: 'a', min_accepts: 3, accepted_cids: [fixtureAddress('a')] }),
        invite({ invite_id: 'b', min_accepts: 1, accepted_cids: [fixtureAddress('b'), fixtureAddress('c')] }),
        invite({ invite_id: 'c', min_accepts: 4, accepted_cids: [], state: 'revoked' }),
        invite({ invite_id: 'd', min_accepts: 2, accepted_cids: [], state: 'replacement_required' }),
      ],
    });

    expect(unmetInviteCount(target)).toBe(4);
  });
});

describe('host thread archive decoding',()=>{
 const participant='01jz6y7n8p9q0r1s2t3v4w5x72';
 const root={...message(2),author:{identity:CALLER_ADDRESS,display_name:'Alice',role:'builder'},text:'Thread: Review',scope:{thread_id:MESSAGE_ID},thread_root:{schema_version:1,thread_id:MESSAGE_ID,topic:'Review',creator_participant_id:participant,members:[{identity:CALLER_ADDRESS,participant_id:participant}],idempotency_key:'host-secret',fingerprint:'0'.repeat(64)}};
 const child={...message(3),message_id:'01jz6y7n8p9q0r1s2t3v4w5x73',scope:{thread_id:MESSAGE_ID,parent_key:`message:${MESSAGE_ID}`},source_reply_to:{wire_id:'root-copy'}};
 const rejection={version:1,room_id:ROOM_ID,seq:4,record_id:`${ROOM_ID}:4`,at:AT,kind:'intake_rejection',source_kind:'message',source_msg_id:0,source_wire_id:'rejected-wire',sender_identity:CALLER_ADDRESS,sender_participant_id:participant,fingerprint:'0'.repeat(64),error:'reply_target_unavailable',notification_attempt_claimed:true};
 const skipped={...event(5),kind:'relay_result',intent_record_id:`${ROOM_ID}:4`,status:'skipped_reply_unavailable'};
 it('accepts complete host root, descendant, rejection and unavailable relay rows with global IDs',()=>{
  expect(isHistoryDto([message(1),root,child,rejection,skipped])).toBe(true);
  expect(projectChat([root,child] as CommunicationRecordDto[]).map(x=>'text' in x ? x.text : '')).toEqual(['Thread: Review','message 3']);
 });
 it('rejects malformed thread metadata, rejection subjects, and participant-local record IDs',()=>{
  const variants=[
   {...root,record_id:`${ROOM_ID}:participant:${participant}:2`},
   {...root,scope:{...root.scope,extra:true}},
   {...root,scope:{thread_id:MESSAGE_ID,parent_key:`message:${MESSAGE_ID}`}},
   {...root,thread_root:{...root.thread_root,members:[...root.thread_root.members,...root.thread_root.members]}},
   {...root,thread_root:{...root.thread_root,creator_participant_id:child.message_id}},
   {...root,thread_root:{...root.thread_root,members:[{...root.thread_root.members[0],extra:true}]}},
   {...root,thread_root:{...root.thread_root,fingerprint:'bad'}},
   {...root,thread_root:{...root.thread_root,topic:' padded '}},
   {...child,scope:{...child.scope,parent_key:'unknown'}},
   {...child,scope:{thread_id:MESSAGE_ID}},
   {...rejection,source_file_id:2}, {...rejection,source_kind:'file'}, {...rejection,extra:true},
  ];
  for(const row of variants) expect(isHistoryDto([row])).toBe(false);
 });
});
