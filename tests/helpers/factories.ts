import { members } from '../../src/db/schema';
import type { AppConfig } from '../../src/config/env';
import type { Db } from '../../src/db/client';
import { normalizeEmail } from '../../src/domain/members/contact';
import { FieldCipher } from '../../src/lib/crypto';

/** Synthetic test data only. 555-01XX numbers are reserved for fiction. */
export interface MemberSeed {
  email?: string;
  firstName?: string;
  lastName?: string;
  dob?: string;
  phone?: string;
  state?: string;
  addressLine1?: string;
  city?: string;
  zip?: string;
}

export async function insertMember(
  db: Db,
  config: AppConfig,
  seed: MemberSeed = {},
): Promise<{ id: string; email: string }> {
  const cipher = new FieldCipher(config.FIELD_ENCRYPTION_KEYS);
  const email = seed.email ?? `member.${Math.random().toString(36).slice(2, 10)}@example.com`;
  const [row] = await db
    .insert(members)
    .values({
      email,
      emailNormalized: normalizeEmail(email),
      firstName: seed.firstName ?? 'Test',
      lastName: seed.lastName ?? 'Member',
      dobEnc: cipher.encrypt(seed.dob ?? '1985-06-15', 'members.dob'),
      phoneEnc: cipher.encrypt(seed.phone ?? '+15125550100', 'members.phone'),
      addressLine1: seed.addressLine1 ?? '1 Test St',
      city: seed.city ?? 'Austin',
      state: seed.state ?? 'TX',
      zip: seed.zip ?? '78701',
    })
    .returning({ id: members.id });
  return { id: row!.id, email };
}
