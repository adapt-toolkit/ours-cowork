const PRINCIPAL_CID = /^[0-9a-f]{64}$/i;
const FORBIDDEN_NAME = /[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function identityAddress(name: string, principalCid: string): string {
  return `${name}@${principalCid.toUpperCase()}`;
}

export function parseIdentityAddress(address: string): { name: string; principalCid: string } | undefined {
  const at = address.lastIndexOf('@');
  if (at < 1) return undefined;
  const name = address.slice(0, at);
  const principalCid = address.slice(at + 1);
  if (!PRINCIPAL_CID.test(principalCid) || [...name].length > 64 || name !== name.normalize('NFC')
    || name === '.' || name === '..' || FORBIDDEN_NAME.test(name)) return undefined;
  return { name, principalCid: principalCid.toUpperCase() };
}
