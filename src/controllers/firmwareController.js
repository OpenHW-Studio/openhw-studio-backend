import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIRMWARE_DIR = path.resolve(__dirname, '../../firmware');
const REGISTRY_PATH = path.join(FIRMWARE_DIR, 'registry.json');
const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_PATH)) return [];
  const raw = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const entries = Array.isArray(raw?.firmware) ? raw.firmware : [];
  return entries.map((entry) => {
    const file = path.basename(String(entry.file || ''));
    const fullPath = path.resolve(FIRMWARE_DIR, file);
    const insideDir = fullPath.startsWith(FIRMWARE_DIR + path.sep);
    const exists = insideDir && file && fs.existsSync(fullPath);
    const sizeBytes = exists ? fs.statSync(fullPath).size : 0;
    return {
      id: String(entry.id || ''),
      boardType: String(entry.boardType || ''),
      name: String(entry.name || ''),
      format: String(entry.format || 'bin'),
      sizeBytes,
      url: `/api/firmware/${encodeURIComponent(String(entry.id || ''))}`,
      _file: file,
      _fullPath: fullPath,
      _exists: exists,
    };
  }).filter((e) => e.id && SAFE_ID_RE.test(e.id));
}

export function listFirmware(_req, res) {
  try {
    const items = loadRegistry()
      .filter((e) => e._exists)
      .map(({ _file, _fullPath, _exists, ...pub }) => pub);
    return res.status(200).json({ firmware: items });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to read firmware registry' });
  }
}

export function getFirmwareBinary(req, res) {
  const id = String(req.params?.id || '').trim();
  if (!id || !SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid firmware id' });
  }
  const entry = loadRegistry().find((e) => e.id === id && e._exists);
  if (!entry) {
    return res.status(404).json({ error: `Firmware '${id}' not found` });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(entry.sizeBytes));
  res.setHeader('Content-Disposition', `attachment; filename="${entry._file}"`);
  return fs.createReadStream(entry._fullPath).pipe(res);
}

