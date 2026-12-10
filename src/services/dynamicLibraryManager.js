/**
 * dynamicLibraryManager.js  —  src/services/dynamicLibraryManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Manages the two-tier library pool:
 *
 *   permanent/  — Pre-installed libraries listed in src/config/libraries.json.
 *                 Downloaded once on server boot, never pruned.
 *
 *   cache/      — Dynamically fetched libraries (latest or specific versions).
 *                 LRU-pruned past LIB_CACHE_MAX_MB (default 512 MB, prune to
 *                 LIB_CACHE_TARGET_MB, default 400 MB).
 *                 Versioned entries stored under cache/<Name>@<version>/.
 *
 * Public API:
 *   syncPermanentLibraries()               — called once at server boot
 *   fetchAndExtractLibrary(name, dir, ver) — low-level single-library fetch
 *   ensureLibrariesForCompile(entries)     — called before every compilation
 *                                           returns ordered --libraries paths
 */

import fs   from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import AdmZip from 'adm-zip';
import { execFile } from 'child_process';
import util from 'util';
import { getLibraryMetadata } from './libraryIndexService.js';
import { getCacheDir, getPermanentDir } from '../compiler/paths.js';

const execFileAsync = util.promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const CACHE_DIR     = getCacheDir();
const PERM_DIR      = getPermanentDir();
const CONFIG_FILE   = path.resolve(__dirname, '../config/libraries.json');
const ARDUINO_CLI_PATH = process.env.ARDUINO_CLI_PATH || 'arduino-cli';

// ─── Cache storage limits (env-configurable for Docker deploys) ─────────────
// LIB_CACHE_MAX_MB:    hard cap for data/libraries/cache (default 512 MB).
// LIB_CACHE_TARGET_MB: prune down to this after exceeding the cap (default 400 MB).
const parseMb = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const MAX_CACHE_MB = parseMb(process.env.LIB_CACHE_MAX_MB, 512);
const TARGET_CACHE_MB = Math.min(parseMb(process.env.LIB_CACHE_TARGET_MB, 400), MAX_CACHE_MB);
const MAX_CACHE_SIZE    = MAX_CACHE_MB * 1024 * 1024;    // cache only
const PRUNE_TARGET_SIZE = TARGET_CACHE_MB * 1024 * 1024;

// ─── Utility ─────────────────────────────────────────────────────────────────

function getDirectorySize(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        total += entry.isDirectory() ? getDirectorySize(full) : fs.statSync(full).size;
    }
    return total;
}

// ─── LRU pruner (cache only, never touches permanent) ────────────────────────

function pruneCache() {
    if (!fs.existsSync(CACHE_DIR)) return;

    let cacheSize = getDirectorySize(CACHE_DIR);
    if (cacheSize <= MAX_CACHE_SIZE) return;

    console.log(`[LibraryCache] Cache size (${(cacheSize / 1024 / 1024).toFixed(2)} MB) exceeds ${MAX_CACHE_MB} MB limit. Pruning to ${TARGET_CACHE_MB} MB...`);

    const libs = fs.readdirSync(CACHE_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => {
            const p = path.join(CACHE_DIR, d.name);
            return { path: p, name: d.name, atime: fs.statSync(p).atimeMs, size: getDirectorySize(p) };
        })
        .sort((a, b) => a.atime - b.atime); // oldest first

    for (const lib of libs) {
        if (cacheSize <= PRUNE_TARGET_SIZE) break;
        try {
            fs.rmSync(lib.path, { recursive: true, force: true });
            cacheSize -= lib.size;
            console.log(`[LibraryCache] Pruned: ${lib.name}`);
        } catch (err) {
            console.error(`[LibraryCache] Error pruning ${lib.name}:`, err.message);
        }
    }
    
    syncLibrariesIndexFile();
}

// ─── Sync Index File ─────────────────────────────────────────────────────────

/**
 * Updates src/config/libraries.json to reflect the current state of both
 * permanent and cached libraries, serving as a live index for the UI.
 */
export function syncLibrariesIndexFile() {
    try {
        let config = { permanent: [] };
        if (fs.existsSync(CONFIG_FILE)) {
            config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        }

        const cached = [];
        if (fs.existsSync(CACHE_DIR)) {
            for (const entry of fs.readdirSync(CACHE_DIR, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    cached.push(entry.name);
                }
            }
        }

        const newConfig = {
            permanent: config.permanent || [],
            cached
        };

        fs.writeFileSync(CONFIG_FILE, JSON.stringify(newConfig, null, 4));
    } catch (err) {
        console.error('[LibrarySync] Failed to sync libraries.json index:', err.message);
    }
}

// ─── Safe zip extraction ──────────────────────────────────────────────────────
// Defense in depth on top of AdmZip (0.5.17 already strips `../`/absolute
// prefixes on extractAllTo — verified empirically): enforce containment
// ourselves, reject symlink entries, and cap entry count + total
// uncompressed size so a hostile/corrupt archive (e.g. a compromised CDN
// object for a whitelisted library name) cannot zip-bomb or escape the
// library pool into the backend/compiler filesystem.
const MAX_DOWNLOAD_BYTES = parseMb(process.env.LIB_DOWNLOAD_MAX_MB, 100) * 1024 * 1024;
const MAX_EXTRACT_TOTAL_BYTES = parseMb(process.env.LIB_EXTRACT_MAX_MB, 512) * 1024 * 1024;
const MAX_EXTRACT_ENTRIES = 10000;

function extractZipSafely(zip, targetDir) {
    const root = path.resolve(targetDir);
    const entries = zip.getEntries();
    if (entries.length > MAX_EXTRACT_ENTRIES) {
        throw new Error(`Library zip has too many entries (${entries.length} > ${MAX_EXTRACT_ENTRIES}).`);
    }
    let totalBytes = 0;
    for (const entry of entries) {
        const dest = path.resolve(root, entry.entryName);
        if (dest !== root && !dest.startsWith(`${root}${path.sep}`)) {
            throw new Error(`Refusing zip entry escaping target directory: ${entry.entryName}`);
        }
        // Unix symlink entries (mode type 0o120000 in the high attr bits).
        const unixMode = (entry.attr >>> 16) & 0xffff;
        if ((unixMode & 0o170000) === 0o120000) {
            throw new Error(`Refusing symlinked zip entry: ${entry.entryName}`);
        }
        totalBytes += Number(entry.header?.size || 0);
        if (totalBytes > MAX_EXTRACT_TOTAL_BYTES) {
            throw new Error(`Library zip uncompressed size exceeds cap (${MAX_EXTRACT_TOTAL_BYTES} bytes).`);
        }
        if (entry.isDirectory) {
            fs.mkdirSync(dest, { recursive: true });
            continue;
        }
        const data = entry.getData();
        if (data.length > MAX_EXTRACT_TOTAL_BYTES) {
            throw new Error(`Library zip entry too large: ${entry.entryName}`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
    }
}

function assertSafeLibraryName(libraryName, version) {
    if (typeof libraryName !== 'string' || !libraryName.trim()
        || /[/\\\0]/.test(libraryName)
        || libraryName === '.' || libraryName === '..') {
        throw new Error(`Invalid library name: ${String(libraryName).slice(0, 64)}`);
    }
    if (version != null && !/^[\w.+-]+$/.test(String(version))) {
        throw new Error(`Invalid library version: ${String(version).slice(0, 64)}`);
    }
}

// ─── Core fetch + extract ─────────────────────────────────────────────────────

/**
 * Download a library from the Arduino CDN and extract it into `targetDir`.
 *
 * @param {string}      libraryName  - Exact library name as in the Arduino index.
 * @param {string}      targetDir    - Destination directory.
 * @param {string|null} version      - Specific version string, or null for latest.
 */
export async function fetchAndExtractLibrary(libraryName, targetDir = CACHE_DIR, version = null) {
    // Central path-safety gate for every caller (compile libraries_txt,
    // public /api/lib-zip, admin install, permanent sync): the name is
    // later used in path.join() targets and a rename destination.
    assertSafeLibraryName(libraryName, version);
    fs.mkdirSync(targetDir, { recursive: true });

    const searchTarget = version ? `${libraryName}@${version}` : libraryName;
    console.log(`[LibrarySync] Resolving download URL for ${searchTarget}...`);

    let downloadUrl = null;
    let expectedChecksum = null;

    // A. Fast local resolution
    try {
        const libInfo = getLibraryMetadata(libraryName);
        if (libInfo) {
            if (version && libInfo.releases?.[version]?.resources?.url) {
                downloadUrl = libInfo.releases[version].resources.url;
                expectedChecksum = libInfo.releases[version].resources.checksum || null;
                console.log(`[LibrarySync] [FAST] Resolved ${searchTarget} from local index cache.`);
            } else if (libInfo.latest?.resources?.url) {
                downloadUrl = libInfo.latest.resources.url;
                expectedChecksum = libInfo.latest.resources.checksum || null;
                console.log(`[LibrarySync] [FAST] Resolved latest version for ${libraryName} from local index cache.`);
                if (version) {
                    console.warn(`[LibrarySync] [FAST] Requested version ${version} not found in cache - falling back to latest`);
                }
            }
        }
    } catch (err) {
        console.error(`[LibrarySync] Fast index resolution failed:`, err.message);
    }

    // B. Slow fallback via arduino-cli
    if (!downloadUrl) {
        console.log(`[LibrarySync] [SLOW-FALLBACK] Searching for ${searchTarget} via arduino-cli...`);
        const { stdout } = await execFileAsync(ARDUINO_CLI_PATH, ['lib', 'search', libraryName, '--format', 'json']);

        const jsonStart = stdout.indexOf('{');
        const jsonEnd   = stdout.lastIndexOf('}');
        if (jsonStart === -1 || jsonEnd === -1) throw new Error(`No JSON in arduino-cli output for ${libraryName}`);

        const data    = JSON.parse(stdout.substring(jsonStart, jsonEnd + 1));
        const libInfo = data.libraries?.find(l => l.name === libraryName) ?? data.libraries?.[0];

        if (!libInfo) throw new Error(`Library not found in Arduino index: ${libraryName}`);

        if (version && libInfo.releases?.[version]?.resources?.url) {
            downloadUrl = libInfo.releases[version].resources.url;
            expectedChecksum = libInfo.releases[version].resources.checksum || null;
            console.log(`[LibrarySync] Using specific version ${version} for ${libraryName} (CLI resolved)`);
        } else if (libInfo.latest?.resources?.url) {
            downloadUrl = libInfo.latest.resources.url;
            expectedChecksum = libInfo.latest?.resources?.checksum || expectedChecksum;
            if (version) {
                console.warn(`[LibrarySync] Version ${version} not found for ${libraryName} — falling back to latest (CLI resolved)`);
            }
        }
    }

    if (!downloadUrl) {
        throw new Error(`No download URL found for ${libraryName}`);
    }

    console.log(`[LibrarySync] Downloading from: ${downloadUrl}`);
    const response = await fetch(downloadUrl);
    if (!response.ok) throw new Error(`Download failed: ${response.statusText}`);
    const declaredLength = Number(response.headers?.get?.('content-length') || 0);
    if (declaredLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Library download too large (${declaredLength} > ${MAX_DOWNLOAD_BYTES} bytes).`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Library download too large (${buffer.length} > ${MAX_DOWNLOAD_BYTES} bytes).`);
    }
    // Integrity: verify against the index checksum ("SHA-256:<hex>") when
    // the index provides one, so a tampered CDN object is rejected.
    if (expectedChecksum) {
        const hex = String(expectedChecksum).split(':').pop().trim().toLowerCase();
        if (/^[a-f0-9]{64}$/.test(hex)) {
            const actual = crypto.createHash('sha256').update(buffer).digest('hex');
            if (actual !== hex) {
                throw new Error(`Library checksum mismatch for ${libraryName} (expected ${hex.slice(0, 12)}…, got ${actual.slice(0, 12)}…).`);
            }
        }
    }
    console.log(`[LibrarySync] Extracting ${libraryName} → ${targetDir}`);

    const zip = new AdmZip(buffer);
    extractZipSafely(zip, targetDir);

    const entries = zip.getEntries();
    if (entries.length > 0) {
        const firstEntryName = entries[0].entryName;
        const slashIdx = firstEntryName.indexOf('/');
        if (slashIdx !== -1) {
            const rootFolderName = firstEntryName.substring(0, slashIdx);
            // Verify all entries are under this root folder (and the root
            // itself is a plain name — never '.'/'..' from a crafted zip).
            const hasSingleRoot = rootFolderName !== '.' && rootFolderName !== '..'
                && entries.every(e => e.entryName.startsWith(rootFolderName + '/'));
            if (hasSingleRoot && rootFolderName !== libraryName) {
                const oldPath = path.join(targetDir, rootFolderName);
                const newPath = path.join(targetDir, libraryName);
                if (fs.existsSync(newPath)) {
                    fs.rmSync(newPath, { recursive: true, force: true });
                }
                if (fs.existsSync(oldPath)) {
                    fs.renameSync(oldPath, newPath);
                    console.log(`[LibrarySync] Renamed root directory: ${rootFolderName} → ${libraryName}`);
                }
            }
        }
    }

    pruneCache();
    syncLibrariesIndexFile();
    return true;
}

// ─── Permanent pool sync (called once at boot) ────────────────────────────────

export async function syncPermanentLibraries() {
    if (!fs.existsSync(CONFIG_FILE)) {
        console.log(`[LibrarySync] Config not found: ${CONFIG_FILE}`);
        return;
    }

    let config;
    try {
        config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (err) {
        console.error('[LibrarySync] Failed to parse libraries.json:', err.message);
        return;
    }

    if (!Array.isArray(config.permanent)) return;

    for (const lib of config.permanent) {
        let name = lib;
        let version = null;
        if (lib.includes('@')) {
            const parts = lib.split('@');
            name = parts[0];
            version = parts[1];
        }

        const libPath = path.join(PERM_DIR, name);
        if (!fs.existsSync(libPath)) {
            console.log(`[LibrarySync] Fetching permanent library: ${lib}`);
            try {
                await fetchAndExtractLibrary(name, PERM_DIR, version);
            } catch (err) {
                console.error(`[LibrarySync] Failed to fetch ${lib}:`, err.message);
            }
        } else {
            console.log(`[LibrarySync] Permanent library verified: ${lib}`);
        }
    }
}

// ─── Per-compile library resolution ──────────────────────────────────────────

/**
 * Ensure all libraries required by a compile request are available on disk.
 * Returns an **ordered** list of `--libraries` path arguments to pass to
 * arduino-cli so version-specific overrides shadow the permanent pool.
 *
 * Resolution rules per entry:
 *  1. No version requested  → look in permanent pool; if missing, fetch latest
 *     to general cache.
 *  2. Specific version       → check cache/<Name>@<version>/; if missing,
 *     download that exact version there.
 *  3. If specific version == permanent version, use permanent (no cache hit
 *     needed; arduino-cli resolves from permanent naturally).
 *
 * The returned array is ordered so that version-specific cache dirs come FIRST,
 * guaranteeing they override the permanent pool for the same library.
 *
 * @param {{ name: string, version: string | null }[]} entries
 * @returns {Promise<string[]>} Ordered list of --libraries paths
 */
export async function ensureLibrariesForCompile(entries) {
    if (!entries || entries.length === 0) {
        // No explicit list → return the two default paths
        return [PERM_DIR, CACHE_DIR];
    }

    const versionSpecificPaths = []; // added first (highest priority)
    const needsGenericCache    = []; // missing from perm, will go to CACHE_DIR

    for (const { name, version } of entries) {
        if (version) {
            // ── Specific version requested ────────────────────────────────────
            // Check if the permanent pool already has this exact version
            const permLibDir = path.join(PERM_DIR, name);
            if (fs.existsSync(permLibDir)) {
                // Read the library.properties to check installed version
                const propFile = path.join(permLibDir, 'library.properties');
                try {
                    const props = fs.readFileSync(propFile, 'utf8');
                    const match = props.match(/^version\s*=\s*(.+)$/m);
                    const permVersion = match?.[1]?.trim();
                    if (permVersion === version) {
                        // Exact match in permanent — nothing to do, perm path covers it
                        console.log(`[LibraryResolver] ${name}@${version} satisfied by permanent pool`);
                        continue;
                    }
                } catch { /* property file missing or unreadable — proceed to cache check */ }
            }

            // Check versioned cache dir: cache/<Name>@<version>/
            // The zip from Arduino CDN extracts to a subdirectory like "<Name>/"
            // so we keep the whole versioned parent dir as the --libraries target.
            const versionedCacheDir = path.join(CACHE_DIR, `${name}@${version}`);
            if (!fs.existsSync(versionedCacheDir)) {
                console.log(`[LibraryResolver] Fetching ${name}@${version} to versioned cache...`);
                try {
                    await fetchAndExtractLibrary(name, versionedCacheDir, version);
                } catch (err) {
                    console.error(`[LibraryResolver] Failed to fetch ${name}@${version}:`, err.message);
                    // Fall back: add generic cache dir so we at least try permanent/general cache
                }
            } else {
                // Touch so LRU pruner knows it's recently used
                try { fs.utimesSync(versionedCacheDir, new Date(), new Date()); } catch { /* ignore */ }
            }

            if (fs.existsSync(versionedCacheDir)) {
                versionSpecificPaths.push(versionedCacheDir);
            }
        } else {
            // ── No version specified — use latest from permanent or general cache ──
            const permLibDir = path.join(PERM_DIR, name);
            if (fs.existsSync(permLibDir)) {
                console.log(`[LibraryResolver] ${name} satisfied by permanent pool (latest)`);
                // Permanent path is always included — nothing extra needed
            } else {
                // Check general cache
                const cacheLibDir = path.join(CACHE_DIR, name);
                if (!fs.existsSync(cacheLibDir)) {
                    console.log(`[LibraryResolver] Fetching ${name} (latest) to general cache...`);
                    try {
                        await fetchAndExtractLibrary(name, CACHE_DIR, null);
                    } catch (err) {
                        console.error(`[LibraryResolver] Failed to fetch ${name}:`, err.message);
                    }
                } else {
                    try { fs.utimesSync(cacheLibDir, new Date(), new Date()); } catch { /* ignore */ }
                }
                needsGenericCache.push(name);
            }
        }
    }

    // Build final --libraries path list:
    // 1. Version-specific cache dirs (highest priority — override permanent)
    // 2. Permanent pool
    // 3. General cache dir (for latest-version downloads)
    const result = [...versionSpecificPaths, PERM_DIR, CACHE_DIR];

    // Deduplicate while preserving order
    return [...new Set(result)];
}
