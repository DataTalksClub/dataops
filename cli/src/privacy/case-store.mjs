import {
  createCipheriv, createDecipheriv, randomBytes, randomUUID,
} from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = openSync(directory, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

export function createStore(root) {
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST" || !lstatSync(root).isDirectory() || readdirSync(root).length > 0) {
      throw error;
    }
  }
  // The first exclusive mkdir claims the store if another creator also saw an empty root.
  for (const folder of ["operator", "recipient", "restricted"]) {
    mkdirSync(join(root, folder), { mode: 0o700 });
  }
  return openStore(root);
}

export function openStore(root) {
  return {
    read(folder, name) {
      return JSON.parse(readFileSync(join(root, folder, name), "utf8"));
    },
    exists(folder, name) {
      return existsSync(join(root, folder, name));
    },
    write(folder, name, data) {
      const directory = join(root, folder);
      const temporary = join(directory, randomUUID());
      const handle = openSync(temporary, "wx", 0o600);
      try {
        try {
          writeFileSync(handle, typeof data === "string" ? data : JSON.stringify(data, null, 2) + "\n");
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
        renameSync(temporary, join(directory, name));
        syncDirectory(directory);
      } finally {
        if (existsSync(temporary)) unlinkSync(temporary);
      }
    },
    remove(folder, name) {
      unlinkSync(join(root, folder, name));
      syncDirectory(join(root, folder));
    },
    locked(fn) {
      const lock = join(root, "operator", "lock");
      mkdirSync(lock, { mode: 0o700 });
      let result;
      try {
        result = fn();
      } catch (error) {
        rmdirSync(lock);
        throw error;
      }
      // An async operation holds the lock until it settles.
      if (typeof result?.then === "function") return result.finally(() => rmdirSync(lock));
      rmdirSync(lock);
      return result;
    },
  };
}

export function seal(key, value, binding) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(binding));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function unseal(key, envelope, binding) {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const value = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(value.toString("utf8"));
}
