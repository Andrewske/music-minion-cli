/**
 * SAF URI -> library-relative path (the join key with the backend's
 * `library_relpath`).
 *
 * Document ids are opaque per the Android contract. AOSP's
 * ExternalStorageProvider happens to emit `<rootId>:<path>` (e.g.
 * `primary:Music/EDM/2026/x.mp3`), so decoding a relpath from the URI is
 * only valid for that provider: every URI is checked against it first.
 *
 * URI shapes (expo-file-system lists children via DocumentFile):
 *   tree root:  content://<authority>/tree/<treeId>
 *   child:      content://<authority>/tree/<treeId>/document/<docId>[/]
 * Ids are percent-encoded exactly once (`/` -> %2F, `:` -> %3A), so a file
 * literally named `a%2Fb.mp3` arrives as `a%252Fb.mp3` and must decode once.
 */

export const EXTERNAL_STORAGE_AUTHORITY = 'com.android.externalstorage.documents';

export interface SafUriParts {
  authority: string;
  treeId: string;
  documentId: string | null;
}

const SAF_URI_RE = /^content:\/\/([^/]+)\/tree\/([^/]+)(?:\/document\/([^/]+))?\/?$/;

function decodeOnce(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null; // malformed escape sequence
  }
}

/** Split a SAF tree/document URI into its decoded parts, or null if not one. */
export function parseSafUri(uri: string): SafUriParts | null {
  const match = SAF_URI_RE.exec(uri);
  if (!match) return null;
  const [, authority, rawTree, rawDoc] = match;
  const treeId = decodeOnce(rawTree);
  const documentId = rawDoc === undefined ? null : decodeOnce(rawDoc);
  if (treeId === null || (rawDoc !== undefined && documentId === null)) return null;
  return { authority, treeId, documentId };
}

/** Child prefix of a document id: `primary:` (a storage root) has no slash. */
function childPrefix(rootDocId: string): string {
  return rootDocId.endsWith(':') || rootDocId.endsWith('/') ? rootDocId : `${rootDocId}/`;
}

function hasCleanSegments(relpath: string): boolean {
  return relpath.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * Relpath of a document under the picked tree root, NFC-normalized, or null
 * when the URI is from another provider/tree or escapes the root.
 */
export function relpathFromDocumentUri(rootUri: string, documentUri: string): string | null {
  const root = parseSafUri(rootUri);
  const doc = parseSafUri(documentUri);
  if (!root || !doc || doc.documentId === null) return null;
  if (root.authority !== EXTERNAL_STORAGE_AUTHORITY || doc.authority !== root.authority) return null;
  const rootDocId = root.documentId ?? root.treeId;
  if (doc.treeId !== root.treeId) return null;
  const prefix = childPrefix(rootDocId);
  if (!doc.documentId.startsWith(prefix)) return null;
  const relpath = doc.documentId.slice(prefix.length).normalize('NFC');
  return relpath && hasCleanSegments(relpath) ? relpath : null;
}

/** Normalize a backend relpath the same way the index keys are built. */
export function normalizeRelpath(relpath: string): string {
  return relpath.normalize('NFC');
}

/** Last path segment (file or folder name). */
export function basename(relpath: string): string {
  const trimmed = relpath.endsWith('/') ? relpath.slice(0, -1) : relpath;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}
