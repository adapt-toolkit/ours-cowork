export const PEER_PRINCIPAL_CID = 'B'.repeat(64);

export function fixtureAddress(name, principalCid = PEER_PRINCIPAL_CID) {
  return `${name}@${principalCid}`;
}
