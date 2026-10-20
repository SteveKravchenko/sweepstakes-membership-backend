/**
 * The account page's profile tab (M3.1, K13): read the contact details, change the phone and the
 * address. The state is checked again on every address change (C7, REQ-ELIG-2): New York,
 * Florida and places outside the 50 states + DC are refused. Name, date of birth and email are
 * not changed online (eligibility and the Early Bird match depend on them; support does it).
 * A card update uses the address of record (D55), so the new address applies from then on.
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { members } from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import { isEligibleState } from '../eligibility/index.js';
import { contactFields, formatUsPhone } from './contact.js';

export const profileUpdateBody = z
  .object({
    phone: contactFields.phone.optional(),
    /** All four together, so a half-changed address can't be stored. */
    address: z
      .object({
        addressLine1: contactFields.addressLine1,
        city: contactFields.city,
        state: contactFields.state,
        zip: contactFields.zip,
      })
      .optional(),
  })
  .refine((b) => b.phone !== undefined || b.address !== undefined, {
    message: 'Nothing to change: send a phone number or an address.',
  });

export type ProfileUpdate = z.output<typeof profileUpdateBody>;

export interface ProfileView {
  firstName: string;
  lastName: string;
  email: string;
  emailVerified: boolean;
  /** (XXX) XXX-XXXX; null if the stored value can't be read (logged, never shown). */
  phone: string | null;
  address: { addressLine1: string; city: string; state: string; zip: string };
}

export interface ProfileDeps {
  db: Db;
  fieldKeys: FieldKey[];
}

/** The profile tab's data. No date of birth: it is never shown back (REQ-SEC-1). */
export async function readProfile(deps: ProfileDeps, memberId: string): Promise<ProfileView> {
  const [m] = await deps.db.select().from(members).where(eq(members.id, memberId));
  if (!m) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');
  let phone: string | null = null;
  try {
    phone = formatUsPhone(new FieldCipher(deps.fieldKeys).decrypt(m.phoneEnc, 'members.phone'));
  } catch (error) {
    // A missing key version or a bad stored value: the page still works, support is told.
    log.error('ALERT: stored phone could not be read', { memberId, error });
  }
  return {
    firstName: m.firstName,
    lastName: m.lastName,
    email: m.email,
    emailVerified: m.emailVerifiedAt !== null,
    phone,
    address: { addressLine1: m.addressLine1, city: m.city, state: m.state, zip: m.zip },
  };
}

/** Changes the phone and/or the address. Logs which fields changed, never the values. */
export async function updateProfile(
  deps: ProfileDeps,
  memberId: string,
  input: ProfileUpdate,
): Promise<ProfileView> {
  if (input.address && !isEligibleState(input.address.state)) {
    throw new ApiError(
      422,
      'STATE_NOT_ELIGIBLE',
      'Membership is only open to residents of the 50 US states and DC, excluding New York and Florida. If you have moved, please contact support.',
      'address.state',
    );
  }
  const changes: Partial<typeof members.$inferInsert> = {};
  if (input.phone !== undefined) {
    changes.phoneEnc = new FieldCipher(deps.fieldKeys).encrypt(input.phone, 'members.phone');
  }
  if (input.address) Object.assign(changes, input.address);
  const updated = await deps.db
    .update(members)
    .set(changes)
    .where(eq(members.id, memberId))
    .returning({ id: members.id });
  if (updated.length === 0) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');
  log.info('Member profile updated', {
    memberId,
    fields: [
      ...(input.phone !== undefined ? ['phone'] : []),
      ...(input.address ? ['address'] : []),
    ],
  });
  return readProfile(deps, memberId);
}
