import fs from "fs";
import path from "path";
import multer from "multer";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const backendRoot = path.resolve(__dirname, '../../');
export const classroomAssetsRoot = process.env.CLASSROOM_UPLOADS_DIR
  ? path.resolve(backendRoot, process.env.CLASSROOM_UPLOADS_DIR)
  : path.resolve(backendRoot, 'data/classroom');

const ensureDir = (dirPath) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

const sanitizeSegment = (value, fallback) =>
  (value || fallback)
    .toString()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || fallback;

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const category = sanitizeSegment(req.body?.category, "misc");
    const classId = sanitizeSegment(req.body?.classId, "shared");
    const destinationDir = path.join(classroomAssetsRoot, category, classId);

    ensureDir(destinationDir);
    cb(null, destinationDir);
  },
  filename: (req, file, cb) => {
    // SECURITY: derive the stored extension from the (allowlisted) MIME
    // type, never from the client-supplied filename. Otherwise an
    // authenticated user could upload "x.html" with a forged image/png
    // mimetype and have it stored + served back as text/html (stored XSS
    // on this origin via the /api/assets/classroom static mount).
    const MIME_TO_EXT = {
      "application/pdf": ".pdf",
      "image/jpeg": ".jpg",
      "image/png": ".png",
      "image/webp": ".webp",
      "image/gif": ".gif",
      "image/svg+xml": ".svg",
    };
    const extension = MIME_TO_EXT[file.mimetype] || ".bin";
    const baseName = path.basename(file.originalname || "upload");
    const safeBaseName = sanitizeSegment(baseName.replace(/\.[^.]*$/, ""), "upload");
    cb(null, `${Date.now()}-${safeBaseName}${extension}`);
  },
});

const fileFilter = (req, file, cb) => {
  const allowedMimeTypes = [
    "application/pdf",
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/svg+xml",
  ];

  if (allowedMimeTypes.includes(file.mimetype)) {
    cb(null, true);
    return;
  }

  cb(new Error("Only PDF and image files are supported."));
};

export const classroomUpload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 10,
  },
});

export const getClassroomAssetPublicPath = (filePath) => {
  const relativePath = path.relative(classroomAssetsRoot, filePath).replace(/\\/g, "/");
  return `/api/assets/classroom/${relativePath}`;
};

export const getClassroomAssetsRoot = () => classroomAssetsRoot;
