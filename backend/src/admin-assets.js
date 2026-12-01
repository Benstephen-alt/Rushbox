import { randomUUID } from "node:crypto";
import { adminError } from "./admin-security.js";

export function decodeAdminUpload(dataUrl, allowPdf = false) {
  const match =
    typeof dataUrl === "string" &&
    dataUrl.match(
      /^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/,
    );
  if (!match || (!allowPdf && match[1] === "application/pdf"))
    throw adminError("Choose a JPEG or PNG image, or a PDF for vehicle documents.", 400);
  const bytes = Buffer.from(match[2], "base64");
  const valid =
    match[1] === "image/jpeg"
      ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : match[1] === "image/png"
        ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : bytes.subarray(0, 5).toString() === "%PDF-";
  if (!valid || bytes.length < 10 || bytes.length > (allowPdf ? 3000000 : 1000000))
    throw adminError(
      `File content is invalid or exceeds ${allowPdf ? "3 MB" : "1 MB"}.`,
      400,
    );
  return { mime: match[1], bytes };
}

export class AdminAssets {
  constructor(db, encryption) {
    this.db = db;
    this.encryption = encryption;
  }
  save(scope, ownerId, dataUrl, metadata = {}) {
    const upload = decodeAdminUpload(dataUrl, scope === "FLEET_DOCUMENT");
    const id = randomUUID();
    const document = {
      id,
      scope,
      ownerId,
      mime: upload.mime,
      ...metadata,
      createdAt: new Date().toISOString(),
    };
    const content =
      scope === "FLEET_DOCUMENT"
        ? Buffer.from(
            JSON.stringify(
              this.encryption.seal({ bytes: upload.bytes.toString("base64") }),
            ),
          )
        : upload.bytes;
    this.db
      .prepare("INSERT INTO admin_assets VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, scope, ownerId, upload.mime, content, JSON.stringify(document));
    return document;
  }
  read(id, scope) {
    const row = this.db
      .prepare("SELECT * FROM admin_assets WHERE id=? AND scope=?")
      .get(id, scope);
    if (!row) throw adminError("File not found.", 404);
    const bytes =
      scope === "FLEET_DOCUMENT"
        ? Buffer.from(
            this.encryption.open(JSON.parse(Buffer.from(row.content).toString())).bytes,
            "base64",
          )
        : Buffer.from(row.content);
    return { mime: row.mime, bytes };
  }
}
