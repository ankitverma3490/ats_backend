import mammoth from 'mammoth';
import { getSignedCloudinaryDownloadUrl } from '../config/cloudinary.js';

function cleanExtractedText(raw = '') {
  return String(raw || '')
    .replace(/\u0000/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parsePdfBuffer(buffer) {
  const mod = await import('pdf-parse');
  // Support both pdf-parse v1 (default function) and v2 (PDFParse class)
  if (typeof mod.PDFParse === 'function') {
    const parser = new mod.PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      return cleanExtractedText(result?.text || '');
    } finally {
      if (typeof parser.destroy === 'function') {
        await parser.destroy().catch(() => {});
      }
    }
  }
  const fn = mod.default || mod;
  if (typeof fn === 'function') {
    const result = await fn(buffer);
    return cleanExtractedText(result?.text || '');
  }
  return '';
}

export async function extractResumeTextFromBuffer(buffer, fileName = '') {
  if (!buffer || buffer.length === 0) return '';
  const lower = String(fileName || '').toLowerCase();

  try {
    if (lower.endsWith('.pdf') || buffer.slice(0, 4).toString() === '%PDF') {
      const text = await parsePdfBuffer(buffer);
      if (text) return text.slice(0, 14000);
    }

    if (lower.endsWith('.docx')) {
      const result = await mammoth.extractRawText({ buffer });
      const text = cleanExtractedText(result?.value || '');
      if (text) return text.slice(0, 14000);
    }

    if (lower.endsWith('.txt')) {
      return cleanExtractedText(buffer.toString('utf8')).slice(0, 14000);
    }

    // Legacy .doc or unknown binary: extract printable ASCII/UTF-8 runs as best-effort fallback
    const fallback = cleanExtractedText(
      buffer
        .toString('latin1')
        .replace(/[^\x20-\x7E\n]/g, ' ')
        .replace(/\s{2,}/g, ' '),
    );
    return fallback.length >= 40 ? fallback.slice(0, 10000) : '';
  } catch (err) {
    console.error(`Resume text extraction failed for "${fileName}":`, err.message);
    return '';
  }
}

export async function extractResumeTextFromUrl(fileUrl, fileName = '') {
  if (!fileUrl) return '';
  try {
    let res = await fetch(fileUrl);
    if (!res.ok && (res.status === 401 || res.status === 403)) {
      const signed = getSignedCloudinaryDownloadUrl(fileUrl);
      if (signed) {
        res = await fetch(signed);
      }
    }
    if (!res.ok) {
      console.error(`Failed to download resume (${res.status}) from ${fileUrl}`);
      return '';
    }
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return extractResumeTextFromBuffer(buffer, fileName || fileUrl);
  } catch (err) {
    console.error('extractResumeTextFromUrl failed:', err.message);
    return '';
  }
}
