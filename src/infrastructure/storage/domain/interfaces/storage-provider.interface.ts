export interface StorageProvider {
  upload(file: Buffer, path: string, mimeType: string): Promise<string>;
  update(file: Buffer, path: string, mimeType: string): Promise<string>;
  delete(path: string): Promise<void>;
  /** Optional per-call expiry in seconds; providers without signing may ignore it. */
  getSignedUrl(path: string, expiresInSeconds?: number): Promise<string>;
}
