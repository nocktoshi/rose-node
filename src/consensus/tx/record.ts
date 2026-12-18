/** Decoded transaction kept so GetTransactionDetails does not need the raw jam. */

export interface TxInputRecord {
  readonly noteName: string;
  readonly amount: string;
  readonly sourceTx: string;
  readonly coinbase: boolean;
  readonly signers: readonly string[];
}

export interface TxOutputRecord {
  readonly noteName: string;
  readonly amount: string;
  readonly lockSummary: string;
  readonly noteData?: string;
}

export interface TxRecord {
  readonly txId: string;
  readonly blockId: string | null;
  readonly height: string | null;
  readonly timestamp: string | null;
  readonly version: number;
  readonly sizeBytes: number;
  readonly totalInput: string;
  readonly totalOutput: string;
  readonly fee: string;
  readonly inputs: readonly TxInputRecord[];
  readonly outputs: readonly TxOutputRecord[];
}
