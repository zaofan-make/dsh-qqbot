/**
 * Identity of the code that is actually running: a digest of the compiled
 * plugin modules and of the `agy` binary. A version string alone cannot tell
 * two builds of `0.4.0` apart, so diagnostics record these digests instead.
 * @module dsh-llm-antigravity-acp/run-fingerprint
 */
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
/** Fallback plugin version when `package.json` cannot be read. */
export const FALLBACK_PLUGIN_VERSION = '0.4.4';
/**
 * Read the declared semver string from `<pluginRoot>/package.json`.
 * @returns the package version, or {@link FALLBACK_PLUGIN_VERSION} when unreadable.
 */
export function readPluginVersion() {
    try {
        const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
        const raw = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (typeof raw?.version === 'string' && raw.version.trim().length > 0) {
            return raw.version.trim();
        }
    }
    catch {
        // Unreadable manifest falls back to the declared constant.
    }
    return FALLBACK_PLUGIN_VERSION;
}
/**
 * Digest of every compiled module next to this one, in name order.
 * @returns the first 12 hex characters of the SHA-256, or `unknown` when unreadable.
 */
export function computePluginBuildDigest() {
    try {
        const dir = dirname(fileURLToPath(import.meta.url));
        const hash = createHash('sha256');
        for (const name of readdirSync(dir).filter(n => n.endsWith('.js')).sort()) {
            hash.update(name).update('\0').update(readFileSync(join(dir, name))).update('\0');
        }
        return hash.digest('hex').slice(0, 12);
    }
    catch {
        return 'unknown';
    }
}
/**
 * Digest of one executable on disk without global caching.
 * @param path - absolute path of the binary.
 * @returns the first 12 hex characters of the SHA-256, or undefined when unreadable.
 */
export function computeBinaryDigest(path) {
    return new Promise(resolve => {
        const hash = createHash('sha256');
        const stream = createReadStream(path);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex').slice(0, 12)));
        stream.on('error', () => resolve(undefined));
    });
}
/**
 * Runtime-owned fingerprint memoizer: avoids module-level singletons, invalidates
 * binary digests when `(mtimeMs, size)` changes, and never caches unreadable failures.
 */
export class RunFingerprintCache {
    buildDigest;
    version;
    binaryDigests = new Map();
    /** @returns cached `version` field from the plugin's `package.json`. */
    pluginVersion() {
        this.version ??= readPluginVersion();
        return this.version;
    }
    /** @returns cached 12-hex build digest of compiled plugin modules. */
    pluginDigest() {
        this.buildDigest ??= computePluginBuildDigest();
        return this.buildDigest;
    }
    /**
     * @param path - absolute path of the `agy` binary.
     * @returns 12-hex SHA-256 of the current file revision, or undefined when unreadable.
     */
    async binaryDigest(path) {
        let cacheKey = path;
        try {
            const info = await stat(path);
            cacheKey = `${path}:${String(info.mtimeMs)}:${String(info.size)}`;
        }
        catch {
            return undefined;
        }
        let pending = this.binaryDigests.get(cacheKey);
        if (pending === undefined) {
            if (this.binaryDigests.size >= 16) {
                const oldest = this.binaryDigests.keys().next().value;
                if (oldest !== undefined)
                    this.binaryDigests.delete(oldest);
            }
            pending = computeBinaryDigest(path).then((digest) => {
                if (digest === undefined)
                    this.binaryDigests.delete(cacheKey);
                return digest;
            });
            this.binaryDigests.set(cacheKey, pending);
        }
        return pending;
    }
}
