import { inspectFile } from '../shared/files';
import type { AllowedExtension } from '../shared/constants';
import { isSha256Hex, sha256Hex } from './checksum';

export interface ScanInput {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  sizeBytes: number;
  maxBytes: number;
  expectedChecksumSha256?: string | null;
}

export interface ScanResult {
  ok: boolean;
  message: string;
  checksumSha256: string;
  extension: AllowedExtension | null;
  mimeType: string;
}

export interface FileScanner {
  scan(input: ScanInput): Promise<ScanResult> | ScanResult;
}

export class SignatureScanner implements FileScanner {
  async scan(input: ScanInput): Promise<ScanResult> {
    const checksumSha256 = sha256Hex(input.bytes);
    const inspection = inspectFile(input.fileName, input.mimeType, input.bytes, input.sizeBytes, input.maxBytes);
    if (!inspection.ok) {
      return { ok: false, message: inspection.message, checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    if (input.expectedChecksumSha256 && !isSha256Hex(input.expectedChecksumSha256)) {
      return { ok: false, message: 'The declared checksum is not a lowercase SHA-256 hash.', checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    if (input.expectedChecksumSha256 && input.expectedChecksumSha256 !== checksumSha256) {
      return { ok: false, message: 'The file checksum did not match the declared checksum.', checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    return { ok: true, message: inspection.message, checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
  }
}
