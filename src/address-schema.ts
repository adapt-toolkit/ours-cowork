import { z } from 'zod';
import { identityAddress, parseIdentityAddress } from './ours-address.ts';

export const IdentityAddressSchema = z.string().transform((value, context) => {
  const address = parseIdentityAddress(value);
  if (address) return identityAddress(address.name, address.principalCid);
  context.addIssue({ code: z.ZodIssueCode.custom, message: 'must be an identity address name@<principal CID>' });
  return z.NEVER;
});
