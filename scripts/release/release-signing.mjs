#!/usr/bin/env node
/**
 * Ed25519 detached release manifest & installer signing helper for Nomsod MCP.
 * Zero external dependencies — uses Node's built-in `node:crypto` Ed25519 support.
 *
 * Commands:
 *   keygen --private <path> --public <path>
 *   sign   --manifest <path> --private <path> [--installer <path>]
 *   verify --manifest <path> --public <path> [--installer <path>]
 */
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SIGNATURE_ALG = "ed25519";

export function canonicalizeManifestForSigning(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Invalid manifest object");
  }
  const sorted = {};
  for (const key of Object.keys(manifest).sort()) {
    if (key === "signature" || key === "signatureAlg") continue;
    sorted[key] = manifest[key];
  }
  return JSON.stringify(sorted);
}

export function sha256FileHex(filePath) {
  const buf = readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function generateSigningKeypair(privateKeyPath, publicKeyPath) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  mkdirSync(path.dirname(privateKeyPath), { recursive: true });
  mkdirSync(path.dirname(publicKeyPath), { recursive: true });
  writeFileSync(privateKeyPath, privateKey, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(privateKeyPath, 0o600);
  } catch {}
  writeFileSync(publicKeyPath, publicKey, "utf8");
  return { privateKeyPath, publicKeyPath };
}

export function signManifestObject(manifest, privateKeyPem, installerPath) {
  const copy = { ...manifest };
  delete copy.signature;
  delete copy.signatureAlg;
  if (installerPath) {
    copy.installerSha256 = sha256FileHex(installerPath);
  }
  const canonical = canonicalizeManifestForSigning(copy);
  const sigBuf = crypto.sign(null, Buffer.from(canonical, "utf8"), privateKeyPem);
  return {
    ...copy,
    signatureAlg: SIGNATURE_ALG,
    signature: sigBuf.toString("base64")
  };
}

export function verifyManifestObject(manifest, publicKeyPem, installerPath) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, error: "invalid_manifest_object" };
  }
  if (manifest.signatureAlg !== SIGNATURE_ALG) {
    return { ok: false, error: `unsupported_signature_alg:${String(manifest.signatureAlg ?? "")}` };
  }
  if (typeof manifest.signature !== "string" || !manifest.signature.trim()) {
    return { ok: false, error: "missing_signature" };
  }
  let sigBuf;
  try {
    sigBuf = Buffer.from(manifest.signature.trim(), "base64");
  } catch {
    return { ok: false, error: "invalid_signature_base64" };
  }
  if (sigBuf.length !== 64) {
    return { ok: false, error: "invalid_signature_length" };
  }
  const canonical = canonicalizeManifestForSigning(manifest);
  const valid = crypto.verify(null, Buffer.from(canonical, "utf8"), publicKeyPem, sigBuf);
  if (!valid) {
    return { ok: false, error: "signature_mismatch" };
  }
  if (installerPath) {
    const expectedInstallerSha =
      typeof manifest.installerSha256 === "string"
        ? manifest.installerSha256.trim().toLowerCase()
        : "";
    if (!/^[0-9a-f]{64}$/.test(expectedInstallerSha)) {
      return { ok: false, error: "missing_installer_sha256" };
    }
    const actualInstallerSha = sha256FileHex(installerPath);
    if (actualInstallerSha !== expectedInstallerSha) {
      return { ok: false, error: "installer_sha256_mismatch" };
    }
  }
  return { ok: true };
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1];
      args[key] = val;
      i += 1;
    } else {
      args._.push(token);
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    if (cmd === "keygen") {
      if (!args.private || !args.public) {
        throw new Error("Usage: release-signing.mjs keygen --private <path> --public <path>");
      }
      if (existsSync(args.private) && existsSync(args.public) && !args.force) {
        console.log(`Keypair already exists at ${args.private}`);
        process.exit(0);
      }
      generateSigningKeypair(args.private, args.public);
      console.log(`Generated Ed25519 release signing keypair: ${args.public}`);
      process.exit(0);
    }
    if (cmd === "sign") {
      if (!args.manifest || !args.private) {
        throw new Error("Usage: release-signing.mjs sign --manifest <path> --private <path> [--installer <path>]");
      }
      const raw = JSON.parse(readFileSync(args.manifest, "utf8"));
      const priv = readFileSync(args.private, "utf8");
      const signed = signManifestObject(raw, priv, args.installer);
      writeFileSync(args.manifest, JSON.stringify(signed, null, 2) + "\n", "utf8");
      process.exit(0);
    }
    if (cmd === "verify") {
      if (!args.manifest || !args.public) {
        throw new Error("Usage: release-signing.mjs verify --manifest <path> --public <path> [--installer <path>]");
      }
      const raw = JSON.parse(readFileSync(args.manifest, "utf8"));
      const pub = readFileSync(args.public, "utf8");
      const res = verifyManifestObject(raw, pub, args.installer);
      if (!res.ok) {
        console.error(`Manifest signature verification failed: ${res.error}`);
        process.exit(2);
      }
      process.exit(0);
    }
    throw new Error(`Unknown command: ${String(cmd ?? "")}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
