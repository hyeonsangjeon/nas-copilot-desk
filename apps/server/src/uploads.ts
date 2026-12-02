import fs from "node:fs/promises";
import path from "node:path";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { resolveWorkspaceDirectory } from "./workspace.js";

export const MAX_UPLOAD_FILES = 8;
export const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;

const MAX_UPLOAD_NAME_LENGTH = 180;
const MAX_COLLISION_ATTEMPTS = 1_000;

export interface WorkspaceUploadInput {
  name: string;
  type?: string;
  data: Uint8Array;
}

export interface UploadedWorkspaceFile {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  type: string;
}

export async function saveWorkspaceUploads(
  candidate: string,
  allowedRoots: string[],
  inputs: WorkspaceUploadInput[],
): Promise<UploadedWorkspaceFile[]> {
  validateUploadBatch(inputs);
  const { requestedPath, realPath } = await resolveWorkspaceDirectory(candidate, allowedRoots);
  const uploaded: UploadedWorkspaceFile[] = [];

  for (const input of inputs) {
    const name = sanitizeUploadName(input.name);
    const savedName = await writeUniqueFile(realPath, name, input.data);
    uploaded.push({
      name: savedName,
      path: path.join(requestedPath, savedName),
      relativePath: savedName,
      size: input.data.byteLength,
      type: sanitizeMediaType(input.type),
    });
  }

  return uploaded;
}

export function sanitizeUploadName(input: string): string {
  const normalized = input
    .normalize("NFC")
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[ .]+$/, "");
  const fallback = normalized || "upload.bin";
  return truncateFileName(fallback, MAX_UPLOAD_NAME_LENGTH);
}

function validateUploadBatch(inputs: WorkspaceUploadInput[]): void {
  if (inputs.length === 0) {
    throw new ClientSafeError(400, "upload_files_required", "Choose at least one file to upload.");
  }
  if (inputs.length > MAX_UPLOAD_FILES) {
    throw new ClientSafeError(413, "too_many_upload_files", `Upload up to ${MAX_UPLOAD_FILES} files at a time.`);
  }
  let totalBytes = 0;
  for (const input of inputs) {
    if (input.data.byteLength > MAX_UPLOAD_FILE_BYTES) {
      throw new ClientSafeError(413, "upload_file_too_large", "Each uploaded file must be 25 MB or smaller.");
    }
    totalBytes += input.data.byteLength;
  }
  if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
    throw new ClientSafeError(413, "upload_batch_too_large", "Each upload batch must be 50 MB or smaller.");
  }
}

async function writeUniqueFile(directory: string, preferredName: string, data: Uint8Array): Promise<string> {
  for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const name = collisionName(preferredName, attempt);
    try {
      await fs.writeFile(path.join(directory, name), data, { flag: "wx", mode: 0o644 });
      return name;
    } catch (error) {
      if (isNodeError(error, "EEXIST")) continue;
      throw uploadFsError(error);
    }
  }
  throw new ClientSafeError(409, "upload_name_conflict", "A unique upload filename could not be created.");
}

function collisionName(preferredName: string, attempt: number): string {
  if (attempt === 0) return preferredName;
  const extension = path.extname(preferredName);
  const stem = preferredName.slice(0, preferredName.length - extension.length) || "upload";
  const suffix = ` (${attempt})`;
  return `${stem.slice(0, Math.max(1, MAX_UPLOAD_NAME_LENGTH - extension.length - suffix.length))}${suffix}${extension}`;
}

function truncateFileName(name: string, maxLength: number): string {
  if (name.length <= maxLength) return name;
  const extension = path.extname(name);
  const stemLength = Math.max(1, maxLength - extension.length);
  return `${name.slice(0, stemLength)}${extension.slice(0, maxLength - stemLength)}`;
}

function sanitizeMediaType(value: string | undefined): string {
  return value && value.length <= 128 ? value : "application/octet-stream";
}

function uploadFsError(error: unknown): ClientSafeError {
  if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM") || isNodeError(error, "EROFS")) {
    return new ClientSafeError(403, "upload_directory_not_writable", "The selected working directory is not writable.");
  }
  if (isNodeError(error, "ENOSPC")) {
    return new ClientSafeError(507, "upload_storage_full", "The NAS does not have enough free space for this upload.");
  }
  return new ClientSafeError(500, "upload_write_failed", "The file could not be written to the working directory.");
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
