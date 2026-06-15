/**
 * Persistent libp2p node identity (Ed25519). A stable peer id lets the DHT and
 * remote peers remember us across restarts.
 */

import {
  generateKeyPair,
  privateKeyFromProtobuf,
  privateKeyToProtobuf,
} from '@libp2p/crypto/keys';
import type {PrivateKey} from '@libp2p/interface';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

/**
 * Load the Ed25519 private key from `path`, or generate and persist a new one
 * (as protobuf bytes) if the file does not exist.
 */
export const loadOrCreateIdentity = async (
  path: string,
): Promise<PrivateKey> => {
  try {
    return privateKeyFromProtobuf(await readFile(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const key = await generateKeyPair('Ed25519');
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, privateKeyToProtobuf(key));
    return key;
  }
};
