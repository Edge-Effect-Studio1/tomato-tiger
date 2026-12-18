'use strict';
// Allow-list for uploaded files: the extension, the MIME type and the first bytes must all agree. Anything
// else is left out of the record. The survey page applies the same extension list when a file is picked
// (FILE_EXT in js/survey-3.js): keep the two in step.

const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif'];
const extOf = name => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };
const starts = (buf, ...bytes) => bytes.every((b, i) => buf[i] === b);
const IMAGE = {
  'image/jpeg': { ext: 'jpg', magic: b => starts(b, 0xFF, 0xD8, 0xFF) },
  'image/png': { ext: 'png', magic: b => starts(b, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A) },
  'image/webp': { ext: 'webp', magic: b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
};
const ZIP = b => starts(b, 0x50, 0x4B, 0x03, 0x04);
const SHP = b => starts(b, 0x00, 0x00, 0x27, 0x0A);
const DBF = b => [0x02, 0x03, 0x30, 0x31, 0x32, 0x43, 0x63, 0x83, 0x8B, 0xCB, 0xF5].includes(b[0]);
const PRJ = b => /^\s*(PROJCS|GEOGCS|GEOCCS|PROJCRS|GEOGCRS|GEODCRS|COMPD_CS|COMPOUNDCRS|BOUNDCRS|LOCAL_CS)\[/.test(b.toString('utf8'));
const OCTET = 'application/octet-stream';
// binary (data URI) types per list
const BINARY = {
  additionalBoundaries: {
    zip: { mime: ['application/zip', 'application/x-zip-compressed', 'application/x-zip', 'multipart/x-zip', OCTET], magic: ZIP },
    shp: { mime: ['application/x-shp', 'application/x-esri-shape', 'application/vnd.shp', OCTET], magic: SHP },
    shx: { mime: ['application/x-shx', 'application/x-esri-shape', 'application/vnd.shx', OCTET], magic: SHP },
    dbf: { mime: ['application/dbf', 'application/x-dbf', 'application/vnd.dbf', 'application/x-dbase', OCTET], magic: DBF },
    prj: { mime: ['text/plain', 'application/x-prj', OCTET], magic: PRJ },
  },
  soilLabFiles: {
    pdf: { mime: ['application/pdf', OCTET], magic: b => b.toString('latin1', 0, 5) === '%PDF-' },
    xls: { mime: ['application/vnd.ms-excel', 'application/msexcel', OCTET], magic: b => starts(b, 0xD0, 0xCF, 0x11, 0xE0) },
    xlsx: { mime: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel', 'application/zip', OCTET], magic: ZIP },
  },
};
// text types per list: what the first character must look like
const TEXT = {
  additionalBoundaries: {
    kml: t => t[0] === '<', gpx: t => t[0] === '<', xml: t => t[0] === '<',
    geojson: t => t[0] === '{' || t[0] === '[', json: t => t[0] === '{' || t[0] === '[',
  },
  soilLabFiles: { csv: t => t[0] !== '<' && !/^(MZ|PK|%PDF)/.test(t) },
};
const DATA_RE = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/;
const head = b64 => Buffer.from(b64.slice(0, 64), 'base64');

// An image data URI whose bytes match its MIME type. Returns the file with a matching extension, or null.
// (The page re-encodes pictures as JPEG and keeps the original name, so the name is corrected here.)
function checkImage(filename, dataUri) {
  const m = DATA_RE.exec(dataUri);
  const type = m && Object.prototype.hasOwnProperty.call(IMAGE, m[1]) && IMAGE[m[1]];
  const ext = extOf(filename);
  if (!type || (ext && !IMAGE_EXT.includes(ext)) || !type.magic(head(m[2]))) return null;
  const same = ext === type.ext || (type.ext === 'jpg' && ext === 'jpeg');
  return { filename: same ? filename : (ext ? filename.slice(0, -ext.length - 1) : filename || 'photo') + '.' + type.ext, dataUri };
}

// One entry of additionalBoundaries or soilLabFiles ({filename, text} or {filename, dataUri}), or null.
function checkAttachment(list, f) {
  const filename = f.filename, ext = extOf(filename);
  if (f.dataUri !== undefined) {
    if (/^data:image\//.test(f.dataUri)) return checkImage(filename, f.dataUri);
    const rule = Object.prototype.hasOwnProperty.call(BINARY[list], ext) && BINARY[list][ext];
    const m = rule && DATA_RE.exec(f.dataUri);
    if (!m || !rule.mime.includes(m[1].toLowerCase()) || !rule.magic(head(m[2]))) return null;
    return f;
  }
  const looks = Object.prototype.hasOwnProperty.call(TEXT[list], ext) && TEXT[list][ext];
  const start = String(f.text || '').replace(/^﻿/, '').trimStart().slice(0, 8);
  if (!looks || !start || String(f.text).includes('\0') || !looks(start)) return null;
  return f;
}

module.exports = { checkImage, checkAttachment, extOf };
