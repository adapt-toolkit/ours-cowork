import { createHash } from 'node:crypto';

export const PEER_PRINCIPAL_CID = 'B'.repeat(64);
/** The agent ID every room in these fixtures has. */
export const ROOM_AGENT_ID = '0123456789abcdef'.repeat(2);

/**
 * One fixed agent ID per readable test name; a room's name always gives ROOM_AGENT_ID. The ID keeps the
 * name's first letter when it can, so that names and addresses sort alike.
 */
export function agentId(name) {
  if (/^[0-9a-f]{32}$/.test(name)) return name;
  if (/^(ours-)?cowork[:-]/.test(name)) return ROOM_AGENT_ID;
  const hash = createHash('sha256').update(name).digest('hex'), first = name[0].toLowerCase();
  return (/[a-f]/.test(first) ? first : '') + hash.slice(0, /[a-f]/.test(first) ? 31 : 32);
}

export function fixtureAddress(name, principalCid = PEER_PRINCIPAL_CID) {
  return `${agentId(name)}@${principalCid}`;
}
