// Agents are addressed by permanent agent ID and principal CID: `<agentId>@<principalCid>`. Names are labels.
export { formatAddress as identityAddress, parseAddress as parseIdentityAddress } from '@ours.network/sdk/agents';
import { formatAddress } from '@ours.network/sdk/agents';

/** A room's own address. */
export const roomAddress = (room: { identity_agent_id: string; identity_cid: string }): string =>
  formatAddress(room.identity_agent_id, room.identity_cid);

/** The authenticated sender of a command. */
export const senderAddress = (context: { sender_agent_id: string; sender_cid: string }): string =>
  formatAddress(context.sender_agent_id, context.sender_cid);
