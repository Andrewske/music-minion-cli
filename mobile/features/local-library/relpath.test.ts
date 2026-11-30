import { describe, expect, it } from 'vitest';
import { basename, parseSafUri, relpathFromDocumentUri } from './relpath';

const AUTH = 'content://com.android.externalstorage.documents';
const ROOT = `${AUTH}/tree/primary%3AMusic/`;
const doc = (encodedDocId: string, tree = 'primary%3AMusic'): string => `${AUTH}/tree/${tree}/document/${encodedDocId}`;

describe('parseSafUri', () => {
  it('splits and decodes tree and document ids once', () => {
    expect(parseSafUri(doc('primary%3AMusic%2FEDM%2Fa%20b.mp3'))).toEqual({
      authority: 'com.android.externalstorage.documents',
      treeId: 'primary:Music',
      documentId: 'primary:Music/EDM/a b.mp3',
    });
  });

  it('accepts a bare tree root with or without trailing slash', () => {
    expect(parseSafUri(ROOT)?.documentId).toBeNull();
    expect(parseSafUri(ROOT.slice(0, -1))?.treeId).toBe('primary:Music');
  });

  it('rejects non-SAF and malformed URIs', () => {
    expect(parseSafUri('file:///sdcard/Music/a.mp3')).toBeNull();
    expect(parseSafUri(doc('primary%3AMusic%2F%E0%A4%A.mp3'))).toBeNull();
  });
});

describe('relpathFromDocumentUri', () => {
  it('maps encoded spaces and nested folders', () => {
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic%2FEDM%2F2026%2FJan%2026%2Fx.mp3'))).toBe('EDM/2026/Jan 26/x.mp3');
  });

  it('keeps a literal %2F inside a file name (decodes once)', () => {
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic%2FEDM%2Fa%252Fb.mp3'))).toBe('EDM/a%2Fb.mp3');
  });

  it('NFC-normalizes unicode (NFD from the provider)', () => {
    const nfd = encodeURIComponent('primary:Music/Céline.mp3');
    const rel = relpathFromDocumentUri(ROOT, doc(nfd));
    expect(rel).toBe('Céline.mp3'.replace('C', 'Ce').replace('eé', 'é').replace('é', 'é').normalize('NFC'));
    expect(rel).toBe('Céline.mp3'.normalize('NFC'));
  });

  it('handles directory URIs with a trailing slash', () => {
    expect(relpathFromDocumentUri(ROOT, `${doc('primary%3AMusic%2FEDM')}/`)).toBe('EDM');
  });

  it('rejects a foreign provider authority', () => {
    const foreign = 'content://com.android.providers.media.documents';
    expect(relpathFromDocumentUri(`${foreign}/tree/primary%3AMusic`, `${foreign}/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3`)).toBeNull();
    expect(relpathFromDocumentUri(ROOT, `${foreign}/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3`)).toBeNull();
  });

  it('enforces the segment boundary of the picked root', () => {
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusicArchive%2Fa.mp3'))).toBeNull();
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic'))).toBeNull();
  });

  it('rejects documents from another tree and dot segments', () => {
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic%2Fa.mp3', 'primary%3AOther'))).toBeNull();
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic%2F..%2Fa.mp3'))).toBeNull();
    expect(relpathFromDocumentUri(ROOT, doc('primary%3AMusic%2F%2Fa.mp3'))).toBeNull();
  });

  it('treats a storage-root pick (primary:) as a prefix without slash', () => {
    const storageRoot = `${AUTH}/tree/primary%3A`;
    expect(relpathFromDocumentUri(storageRoot, `${storageRoot}/document/primary%3AMusic%2Fa.mp3`)).toBe('Music/a.mp3');
  });
});

describe('basename', () => {
  it('returns the last segment', () => {
    expect(basename('EDM/2026/x.mp3')).toBe('x.mp3');
    expect(basename('EDM/')).toBe('EDM');
    expect(basename('x.mp3')).toBe('x.mp3');
  });
});
