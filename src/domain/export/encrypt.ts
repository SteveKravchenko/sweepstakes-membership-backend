/**
 * The NSC file is never sent as a plain attachment (REQ-EXP-6, decision 5): the admin downloads
 * it as an AES-256 encrypted ZIP and gives NSC the password by phone. 7-Zip, WinZip and most
 * archive tools open it (Windows Explorer's built-in ZIP does not open AES ZIPs).
 *
 * The password is made here, shown once to the admin and never stored or logged. Its alphabet
 * has no 0/O or 1/I/L, so it can be read out over the phone: 20 characters (about 99 bits).
 */
import { randomBytes } from 'node:crypto';
import { configure, TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';

configure({ useWebWorkers: false });

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * 20 characters, e.g. `K7QM3XTP9RHCWN4E2VAJ` (the password itself has no separators). Uniform:
 * bytes ≥ 248 (8 × 31) are skipped.
 */
export function phonePassword(length = 20): string {
  const chars: string[] = [];
  while (chars.length < length) {
    for (const byte of randomBytes(32)) {
      if (byte >= 248 || chars.length === length) continue;
      chars.push(ALPHABET[byte % ALPHABET.length]!);
    }
  }
  return chars.join('');
}

/** Shown grouped for reading aloud (`K7QM 3XTP 9RHC WN4E 2VAJ`); typed without the spaces. */
export function forReading(password: string): string {
  return password.match(/.{1,4}/g)?.join(' ') ?? '';
}

/** One file in an AES-256 ZIP. */
export async function encryptedZip(
  fileName: string,
  text: string,
  password: string,
): Promise<Uint8Array> {
  if (password.length < 16) throw new Error('Export password too short');
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    password,
    encryptionStrength: 3,
    zipCrypto: false,
  });
  await writer.add(fileName, new TextReader(text));
  return writer.close();
}
