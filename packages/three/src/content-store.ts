/** Persistent binary resources private to one application. All byte counts are decoded file sizes. */
export type ContentStatus = {
  /** A digest of the index text. Empty text until the first commit. */
  revision: string;
  text: string;
  /** Stored blocks, including an interrupted download. */
  objects: Record<string, number>;
  bytes: number;
  limit: number;
  maxBlock: number;
  maxBlocks: number;
  maxIndex: number;
};

export type ContentStore = {
  status(): Promise<ContentStatus>;
  /** Verify on read. Missing blocks return null, damaged blocks reject. */
  read(sha256: string): Promise<ArrayBuffer | null>;
  /** Up to 32 keys. Return only valid keys, without copying block data into the guest. */
  verify?(keys: string[]): Promise<string[]>;
  /** Copies a block and returns its digest. With an expected digest, reject before writing on mismatch. */
  put(bytes: Uint8Array, expected?: string): Promise<string>;
  /** Replace a small index only if its previous revision still matches and retained
   * blocks exist. Release unlisted blocks after activation. Returns the new revision. */
  commit(next: { revision: string; text: string; keep: string[] }): Promise<string>;
};
