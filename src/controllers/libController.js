import { execFile } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import { logAdminAction } from './adminController.js';
import { searchLibrariesLocal, getLibraryMetadata } from '../services/libraryIndexService.js';
import { fetchAndExtractLibrary, syncPermanentLibraries, syncLibrariesIndexFile } from '../services/dynamicLibraryManager.js';
import { getCacheDir, getPermanentDir } from '../compiler/paths.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ARDUINO_CLI_PATH = process.env.ARDUINO_CLI_PATH || 'arduino-cli';

// Single source of truth for the library pool (see src/compiler/paths.js).
const CACHE_DIR = getCacheDir();
const PERM_DIR = getPermanentDir();
const CONFIG_FILE = path.resolve(__dirname, '../config/libraries.json');

// Simple in-memory cache for library searches to boost performance
const searchCache = new Map();
const CACHE_EXPIRY = 60 * 60 * 1000; // 1 hour

export const searchLibrary = (req, res) => {
    const query = req.query.q?.toLowerCase().trim();
    if (!query) {
        return res.status(400).json({ error: 'Search query "q" is required.' });
    }

    // Try fast local search first
    try {
        const localResults = searchLibrariesLocal(query);
        if (localResults && localResults.length > 0) {
            return res.json({ libraries: localResults });
        }
    } catch (err) {
        console.error('[LibrarySearch] Local fast search failed, falling back to cache/CLI:', err.message);
    }

    // Check Cache
    const cached = searchCache.get(query);
    if (cached && (Date.now() - cached.timestamp < CACHE_EXPIRY)) {
        return res.json({ libraries: cached.data, cached: true });
    }

    // ROLE=main runs in Dockerfile.main without arduino-cli; do not spawn CLI on empty local matches.
    if (process.env.ROLE === 'main') {
        return res.json({ libraries: [] });
    }

    // Run: arduino-cli lib search "query" --format json
    execFile(ARDUINO_CLI_PATH, ['lib', 'search', query, '--format', 'json'], { maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
        if (error) {
            console.error('Library search error:', stderr || stdout);
            return res.status(500).json({ error: 'Failed to search library.' });
        }

        try {
            const jsonStr = stdout.substring(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1);
            if (!jsonStr) throw new Error("No JSON found in stdout");

            const data = JSON.parse(jsonStr);
            const libraries = data.libraries || [];

            // Store in Cache
            searchCache.set(query, {
                timestamp: Date.now(),
                data: libraries
            });

            return res.json({ libraries });
        } catch (parseErr) {
            console.error('Failed to parse search results:', parseErr);
            return res.status(500).json({ error: 'Failed to parse search results.' });
        }
    });
};

export const listLibraries = (req, res) => {
    try {
        if (!fs.existsSync(PERM_DIR)) {
            return res.json({ libraries: [] });
        }
        
        // Scan PERM_DIR for folders and try to read library.properties to get the exact version
        const libs = [];
        for (const entry of fs.readdirSync(PERM_DIR, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                const name = entry.name;
                let version = 'unknown';
                
                // Try reading library.properties for actual version
                const propPath = path.join(PERM_DIR, name, 'library.properties');
                if (fs.existsSync(propPath)) {
                    const props = fs.readFileSync(propPath, 'utf8');
                    const verMatch = props.match(/^version=(.*)/m);
                    if (verMatch) version = verMatch[1].trim();
                }
                
                libs.push({
                    library: {
                        name: name.replace(/@.*/, ''), // Strip version from folder name if present
                        version: version
                    }
                });
            }
        }
        
        return res.json({ libraries: libs });
    } catch (err) {
        console.error('Failed to list permanent libraries:', err);
        return res.status(500).json({ error: 'Failed to list installed libraries.' });
    }
};

export const getLibrariesConfig = (req, res) => {
    try {
        const totalSize = getDirectorySize(PERM_DIR);
        if (!fs.existsSync(CONFIG_FILE)) {
            return res.json({ permanent: [], totalSize });
        }
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        return res.json({ permanent: config.permanent || [], totalSize });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to read libraries.json' });
    }
};

export const updateLibrariesConfig = async (req, res) => {
    const { permanent } = req.body;
    if (!Array.isArray(permanent)) {
        return res.status(400).json({ error: 'Invalid config format: expected an array of permanent libraries' });
    }
    
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify({ permanent }, null, 4));
        // Trigger sync asynchronously in background
        syncPermanentLibraries().catch(err => console.error('Background sync failed:', err));
        return res.json({ success: true, message: 'Configuration updated and sync started.' });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to write libraries.json' });
    }
};

function getDirectorySize(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        total += entry.isDirectory() ? getDirectorySize(full) : fs.statSync(full).size;
    }
    return total;
}

export const getCachedLibraries = (req, res) => {
    try {
        if (!fs.existsSync(CACHE_DIR)) return res.json({ cached: [] });
        const libs = fs.readdirSync(CACHE_DIR, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => {
                const p = path.join(CACHE_DIR, d.name);
                return {
                    name: d.name,
                    size: getDirectorySize(p),
                    lastUsed: fs.statSync(p).atimeMs
                };
            })
            .sort((a, b) => b.size - a.size);
        return res.json({ cached: libs });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to read cache directory' });
    }
};

// Resolve `name` strictly inside `rootDir` (admin endpoints accept a
// client-supplied name that ends up in rmSync targets — refuse escapes).
function resolveWithinDir(rootDir, name) {
    const root = path.resolve(rootDir);
    const target = path.resolve(root, String(name || ''));
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) return null;
    return target;
}

export const clearCache = (req, res) => {
    const { name } = req.body;
    try {
        if (name) {
            const target = resolveWithinDir(CACHE_DIR, name);
            if (!target || target === path.resolve(CACHE_DIR)) {
                return res.status(400).json({ error: 'Invalid library name.' });
            }
            if (fs.existsSync(target)) {
                fs.rmSync(target, { recursive: true, force: true });
            }
            syncLibrariesIndexFile();
            return res.json({ success: true, message: `Cleared cached library: ${name}` });
        } else {
            if (fs.existsSync(CACHE_DIR)) {
                fs.rmSync(CACHE_DIR, { recursive: true, force: true });
                fs.mkdirSync(CACHE_DIR, { recursive: true });
            }
            syncLibrariesIndexFile();
            return res.json({ success: true, message: 'Cleared all cached libraries.' });
        }
    } catch (err) {
        return res.status(500).json({ error: 'Failed to clear cache' });
    }
};

export const installLibrary = async (req, res) => {
    const { name } = req.body;
    if (!name) {
        return res.status(400).json({ error: 'Library name is required.' });
    }
    if (typeof name !== 'string' || /[/\\\0]/.test(name) || name === '.' || name === '..') {
        return res.status(400).json({ error: 'Invalid library name.' });
    }

    // SECURITY: Log install attempt
    await logAdminAction(
        req.user?.email || 'unknown-admin',
        'INSTALL_LIBRARY',
        `Installing library: ${name}`,
        { library: name },
        req.ip
    );

    try {
        // Read config
        let config = { permanent: [] };
        if (fs.existsSync(CONFIG_FILE)) {
            config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        }
        if (!config.permanent.includes(name)) {
            config.permanent.push(name);
            fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 4));
        }

        let baseName = name;
        let version = null;
        if (name.includes('@')) {
            const parts = name.split('@');
            baseName = parts[0];
            version = parts[1];
        }

        await fetchAndExtractLibrary(baseName, PERM_DIR, version);
        syncLibrariesIndexFile();
        return res.json({ success: true, message: `Successfully installed ${name} to permanent pool.` });
    } catch (error) {
        console.error('Library install error:', error);
        return res.status(500).json({ error: 'Failed to install library: ' + error.message });
    }
};

export const uninstallLibrary = async (req, res) => {
    const { name } = req.body;
    if (!name) {
        return res.status(400).json({ error: 'Library "name" is required for uninstallation.' });
    }

    // SECURITY: Log uninstall attempt
    await logAdminAction(
        req.user?.email || 'unknown-admin',
        'UNINSTALL_LIBRARY',
        `Uninstalling library: ${name}`,
        { library: name },
        req.ip
    );

    try {
        // Update config
        if (fs.existsSync(CONFIG_FILE)) {
            let config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            if (config.permanent.includes(name)) {
                config.permanent = config.permanent.filter(n => n !== name);
                fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 4));
            }
        }
        
        // Remove directory (contained inside the permanent pool only)
        const libPath = resolveWithinDir(PERM_DIR, name);
        if (!libPath || libPath === path.resolve(PERM_DIR)) {
            return res.status(400).json({ error: 'Invalid library name.' });
        }
        if (fs.existsSync(libPath)) {
            fs.rmSync(libPath, { recursive: true, force: true });
        }
        
        syncLibrariesIndexFile();
        return res.json({ success: true, message: `Successfully uninstalled ${name}.` });
    } catch (error) {
        console.error('Library uninstall error:', error);
        return res.status(500).json({ error: 'Failed to uninstall library: ' + error.message });
    }
};

export const getLibrariesInfo = (req, res) => {
    const namesQuery = req.query.names;
    if (!namesQuery) {
        return res.status(400).json({ error: 'Query parameter "names" is required.' });
    }
    const names = namesQuery.split(',').map(n => n.trim()).filter(Boolean);
    const libraries = {};
    for (const name of names) {
        try {
            const meta = getLibraryMetadata(name);
            if (meta) {
                libraries[name.toLowerCase()] = {
                    name: meta.name,
                    sentence: meta.sentence,
                    author: meta.author,
                    website: meta.website,
                    version: meta.latest?.version
                };
            }
        } catch (err) {
            console.error(`[LibraryInfo] Failed to resolve metadata for "${name}":`, err.message);
        }
    }
    return res.json({ libraries });
};

// Core-bundled libraries (WiFi, BLE, Preferences, HTTPClient, FS, ...)
// live inside the installed hardware cores, never in the user pool. The
// browser compiler's ZIP fallback (/api/lib-zip) needs them too: the
// packed core sets ship only inc/core, so WiFi/Preferences/BLE/USBHID
// sketches failed in-browser 'file not found' while backend (arduino-cli)
// compiled them from the same dirs. Search every installed core version.
function coreLibraryRoots() {
    const roots = [];
    const pkgsDir = path.join(os.homedir(), '.arduino15', 'packages');
    if (!fs.existsSync(pkgsDir)) return roots;
    for (const pkg of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        const hwDir = path.join(pkgsDir, pkg.name, 'hardware', pkg.name);
        if (!fs.existsSync(hwDir)) continue;
        for (const ver of fs.readdirSync(hwDir, { withFileTypes: true })) {
            if (!ver.isDirectory()) continue;
            const libsDir = path.join(hwDir, ver.name, 'libraries');
            if (fs.existsSync(libsDir)) roots.push(libsDir);
        }
    }
    return roots;
}

function findLibraryDir(targetName, archHint = '') {
    const clean = String(targetName || '').trim();
    if (!clean || /[\/\\]|\.\./.test(clean)) return null;
    const underscored = clean.replace(/\s+/g, '_');
    const lower = clean.toLowerCase();
    // Exact folder-name hits in CORE roots win over the pool: the pool may
    // hold a same-named wrong library (e.g. the NINA WiFi shield driver
    // named 'WiFi', or the ESP8266 Preferences shim) that shadows the real
    // core-bundled library for ESP32/RP2040 sketches. Pool entries still
    // win on library.properties-name matches (checked after core exact).
    // Arch-aware ordering: coreLibraryRoots() returns every installed
    // core (esp32, rp2040, ...); same-named core libs (WiFi!) exist in
    // each with different APIs. Prefer roots whose package matches the
    // caller's arch hint ('esp32' | 'rp2040' | 'avr' | 'stm32'| fqbn).
    const hint = String(archHint || '').toLowerCase();
    const coreRoots = coreLibraryRoots().sort((a, b) => {
        const score = (r) => {
            const rl = r.toLowerCase();
            if (hint && rl.includes(`/packages/${hint}/`)) return 0;
            if (hint.includes('esp32') && rl.includes('/esp32/')) return 0;
            if (hint.includes('rp2040') && rl.includes('/rp2040/')) return 0;
            if (hint.includes('rpipico') && rl.includes('/rp2040/')) return 0;
            return 1;
        };
        return score(a) - score(b);
    });
    for (const root of coreRoots) {
        for (const candidate of [clean, underscored]) {
            const p = path.join(root, candidate);
            try {
                if (fs.statSync(p).isDirectory()) return p;
            } catch { /* keep searching */ }
        }
    }
    const roots = [PERM_DIR, CACHE_DIR, path.join(os.homedir(), 'Arduino', 'libraries'), ...coreRoots];

    for (const root of roots) {
        if (!root || !fs.existsSync(root)) continue;
        for (const candidate of [clean, underscored]) {
            const p = path.join(root, candidate);
            if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
        }
        for (const entry of fs.readdirSync(root)) {
            const full = path.join(root, entry);
            try {
                if (!fs.statSync(full).isDirectory()) continue;
            } catch { continue; }
            if (entry.toLowerCase() === lower || entry.toLowerCase() === underscored.toLowerCase()) {
                return full;
            }
            const propsPath = path.join(full, 'library.properties');
            if (fs.existsSync(propsPath)) {
                const props = fs.readFileSync(propsPath, 'utf8');
                const m = /^name\s*=\s*(.+)$/m.exec(props);
                if (m && m[1].trim().toLowerCase() === lower) return full;
            }
        }
    }
    return null;
}

export const getLibraryZip = async (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name || /[\/\\]|\.\./.test(name)) {
        return res.status(400).json({ error: 'Valid query parameter "name" is required.' });
    }
    try {
        let libDir = findLibraryDir(name, String(req.query.arch || req.query.fqbn || ''));
        if (!libDir) {
            try {
                await fetchAndExtractLibrary(name);
                libDir = findLibraryDir(name, String(req.query.arch || req.query.fqbn || ''));
            } catch { /* fall through to 404 */ }
        }
        if (!libDir) {
            return res.status(404).json({ error: `Library "${name}" not found on backend.` });
        }
        const zip = new AdmZip();
        zip.addLocalFolder(libDir, path.basename(libDir), (filename) => !/(^|\/)\./.test(filename));
        const buf = zip.toBuffer();
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Length', String(buf.length));
        res.setHeader('X-Library-SHA256', sha256);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(buf);
    } catch (error) {
        console.error('[LibraryZip] Error packing library:', error);
        return res.status(500).json({ error: 'Failed to pack library ZIP: ' + error.message });
    }
};

let _libIndexCache = null;
let _libIndexBuiltAt = 0;
const LIB_INDEX_TTL_MS = 5 * 60 * 1000;

function parseLibProperties(propsPath, fallbackName) {
    let name = fallbackName;
    let version = '';
    let depends = [];
    let includes = [];
    if (!fs.existsSync(propsPath)) return { name, version, depends, includes };
    try {
        const raw = fs.readFileSync(propsPath, 'utf8');
        const nameMatch = /^name\s*=\s*(.+)$/m.exec(raw);
        if (nameMatch) name = nameMatch[1].trim();
        const verMatch = /^version\s*=\s*(.+)$/m.exec(raw);
        if (verMatch) version = verMatch[1].trim();
        const depMatch = /^depends\s*=\s*(.+)$/m.exec(raw);
        if (depMatch) {
            depends = depMatch[1]
                .split(',')
                .map((d) => d.replace(/\([^)]*\)/g, '').trim())
                .filter(Boolean);
        }
        const incMatch = /^includes\s*=\s*(.+)$/m.exec(raw);
        if (incMatch) {
            includes = incMatch[1]
                .split(',')
                .map((h) => h.trim())
                .filter((h) => /\.h$/i.test(h));
        }
    } catch { /* ignore unreadable properties */ }
    return { name, version, depends, includes };
}

function collectLibraryHeaders(libDir) {
    const headers = new Set();
    for (const dir of [libDir, path.join(libDir, 'src')]) {
        if (!fs.existsSync(dir)) continue;
        try {
            for (const entry of fs.readdirSync(dir)) {
                if (/\.(h|hpp)$/i.test(entry)) headers.add(entry);
            }
        } catch { /* ignore */ }
    }
    return [...headers];
}

function buildLibraryIndex() {
    // Core-bundled libraries too (see coreLibraryRoots): without them the
    // browser autofill cannot map HTTPClient.h/BLEDevice.h/... to a library
    // name, so their ZIPs are never fetched and compiles die 'file not found'.
    const roots = [PERM_DIR, CACHE_DIR, path.join(os.homedir(), 'Arduino', 'libraries'), ...coreLibraryRoots()];
    const headers = {};
    const headerScores = {};
    const libraries = {};

    for (const root of roots) {
        if (!root || !fs.existsSync(root)) continue;
        let entries = [];
        try { entries = fs.readdirSync(root); } catch { continue; }
        for (const entry of entries) {
            if (entry.startsWith('.')) continue;
            const full = path.join(root, entry);
            try { if (!fs.statSync(full).isDirectory()) continue; } catch { continue; }
            const meta = parseLibProperties(path.join(full, 'library.properties'), entry);
            const key = meta.name.toLowerCase();
            // Core-bundled entries win name collisions (HttpClient pool lib
            // vs ESP32 core HTTPClient): roots loop pool-first, so only set
            // from a core root when the existing entry came from the pool —
            // track origin by preferring core roots scanned later.
            const fromCore = coreLibraryRoots().includes(root);
            if (!libraries[key] || (fromCore && libraries[key].__pool)) {
                libraries[key] = { name: meta.name, version: meta.version, depends: meta.depends, ...(fromCore ? {} : { __pool: true }) };
            }
            const foundHeaders = meta.includes.length ? meta.includes : collectLibraryHeaders(full);
            const normLib = meta.name.replace(/[\s_-]+/g, '').toLowerCase();
            for (const hdr of foundHeaders) {
                const normHdr = hdr.replace(/\.(h|hpp)$/i, '').replace(/[\s_-]+/g, '').toLowerCase();
                const score = normLib === normHdr ? 2 : 1;
                if (!headers[hdr] || score > (headerScores[hdr] || 0)) {
                    headers[hdr] = meta.name;
                    headerScores[hdr] = score;
                }
            }
        }
    }
    return { headers, libraries };
}

export const getLibraryIndex = (req, res) => {
    try {
        const now = Date.now();
        if (!_libIndexCache || now - _libIndexBuiltAt > LIB_INDEX_TTL_MS) {
            _libIndexCache = buildLibraryIndex();
            _libIndexBuiltAt = now;
        }
        res.setHeader('Cache-Control', 'public, max-age=300');
        const { headers, libraries } = _libIndexCache;
        const cleanLibs = {};
        for (const [k, v] of Object.entries(libraries)) {
            const { __pool, ...rest } = v;
            cleanLibs[k] = rest;
        }
        return res.json({ headers, libraries: cleanLibs });
    } catch (error) {
        console.error('[LibraryIndex] Failed to build library index:', error);
        return res.status(500).json({ error: 'Failed to build library index: ' + error.message });
    }
};
