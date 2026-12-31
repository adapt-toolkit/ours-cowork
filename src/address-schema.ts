import { z } from 'zod';
import { identityAddress, parseIdentityAddress } from './ours-address.ts';

export const IdentityAddressSchema = z.string().transform((value, context) => {
  const address = parseIdentityAddress(value);
  if (address) return identityAddress(address.agentId, address.principalCid);
  context.addIssue({ code: z.ZodIssueCode.custom, message: 'must be an address <agentId>@<principalCid>' });
  return z.NEVER;
});
