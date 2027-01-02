import type { KeyObject } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { ComputeReply, ComputeRequest, Pairing } from '../shared/bot-compute';

/** A fresh, ordered, binary stream per exchange. Relay labels carry no authority. */
export type ComputeDial = () => Promise<Duplex>;
/** Return the full fingerprint only after independent local comparison, otherwise reject. */
export type ComparePair = (pair: Pairing, fingerprint: string) => Promise<string>;

export interface ComputeEndpoint {
  key: KeyObject;
  enabled(): boolean;
  /** Separate local opt-in to a pending pairing; never enabled by a packet. */
  pairingOpen(): boolean;
  compare: ComparePair;
  // Runner serializes these against the same ComputeHost and commits before returning.
  begin(peer: string, peerNonce: string): Promise<Pairing>;
  accept(pair: Pairing, proof: string, compared: string): Promise<string>;
  paired(peer: string): Promise<boolean>;
  /** Runner returns only the unique active match for this exact pair and project, otherwise undefined. */
  lookupGrant?(peer: string, project: string): string | undefined | Promise<string | undefined>;
  receive(peer: string, request: ComputeRequest, send: (reply: ComputeReply) => Promise<void>, signal: AbortSignal): Promise<void>;
}

export interface ComputeClient {
  key: KeyObject;
  dial: ComputeDial;
  compare: ComparePair;
  paired(host: string): Promise<boolean>;
  save(pair: Pairing, hostProof: string): Promise<void>;
}
