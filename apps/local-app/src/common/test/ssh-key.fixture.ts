import { generateKeyPairSync } from 'node:crypto';
import { utils } from 'ssh2';

/**
 * An ssh2 ed25519 key pair that ssh2 can read back. Its generator drops a leading zero byte of
 * the public key, about once in 250 keys, and the private key is then broken.
 */
export function generateEd25519KeyPair(encryption?: {
  passphrase: string;
  cipher: string;
  rounds: number;
}): { private: string; public: string } {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519', encryption);
    const parsed = [
      utils.parseKey(pair.private, encryption?.passphrase),
      utils.parseKey(pair.public),
    ];
    if (parsed.every((key) => !(key instanceof Error))) return pair;
  }
  throw new Error('ssh2 did not generate a valid ed25519 fixture');
}

function sshField(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/**
 * A fresh OpenSSH ed25519 public key line, such as `ssh-ed25519 AAAA…`. Use it
 * instead of ssh2's `utils.generateKeyPairSync('ed25519').public`: ssh2 drops a
 * leading zero byte from about 1 in 256 public keys, and the strict key
 * validator correctly rejects the resulting 31-byte key.
 */
export function generateEd25519PublicKey(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  // An ed25519 SPKI DER ends with the 32 raw public key bytes.
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const blob = Buffer.concat([sshField(Buffer.from('ssh-ed25519')), sshField(raw)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}
