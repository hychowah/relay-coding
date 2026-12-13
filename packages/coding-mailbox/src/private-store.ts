import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openMailbox(directory: string) {
  if (!isAbsolute(directory)) throw new Error("Choose an absolute mailbox directory.");
  process.umask(0o077);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const folder = lstatSync(directory);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077)) {
    throw new Error("Choose a private mailbox directory owned by the current user (mode 0700).");
  }
  const file = join(directory, "mailbox.sqlite");
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== folder.uid || (stat.mode & 0o077)) {
      throw new Error("Choose a private, regular mailbox database owned by the current user.");
    }
  } finally {
    closeSync(fd);
  }

  return new DatabaseSync(file, { timeout: 5000 });
}
