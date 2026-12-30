import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileSpreadsheet, FileText, Image as ImageIcon, Pencil } from 'lucide-react';
import { Document, Page, pdfjs } from 'react-pdf';
import { mediaUrl } from '../../utils/mediaUrl';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

const IMAGE_EXT_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|svg)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const SHEET_EXT_RE = /\.(xlsx?|csv|ods)$/i;

function stripQuery(url) {
  return String(url || '').split(/[?#]/)[0];
}

function extractFileName(entry, fallback = 'Attachment') {
  if (entry && typeof entry === 'object' && entry.name && entry.name !== 'View file') {
    return String(entry.name);
  }
  const rawUrl = typeof entry === 'string' ? entry : entry?.url || '';
  const clean = stripQuery(rawUrl);
  const seg = clean.split('/').pop() || '';
  if (!seg) return fallback;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function extractUrl(entry) {
  const raw = typeof entry === 'string' ? entry : entry?.url || '';
  return mediaUrl(raw);
}

function formatBytes(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fileKind(url, name) {
  const target = `${stripQuery(url)} ${name}`;
  if (PDF_EXT_RE.test(stripQuery(url)) || PDF_EXT_RE.test(name)) return 'pdf';
  if (IMAGE_EXT_RE.test(stripQuery(url)) || IMAGE_EXT_RE.test(name)) return 'image';
  if (SHEET_EXT_RE.test(target)) return 'sheet';
  return 'file';
}

function fileExtensionLabel(kind, name, url) {
  if (kind === 'pdf') return 'PDF';
  const match = stripQuery(name || url).match(/\.([a-z0-9]{1,5})$/i);
  return match ? match[1].toUpperCase() : 'FILE';
}

function FileTypeBadge({ kind }) {
  if (kind === 'pdf') {
    return (
      <span className="gmail-att-badge is-pdf" aria-hidden="true">
        PDF
      </span>
    );
  }
  if (kind === 'image') {
    return (
      <span className="gmail-att-badge is-image" aria-hidden="true">
        <ImageIcon size={11} strokeWidth={2.2} />
      </span>
    );
  }
  if (kind === 'sheet') {
    return (
      <span className="gmail-att-badge is-sheet" aria-hidden="true">
        <FileSpreadsheet size={11} strokeWidth={2.2} />
      </span>
    );
  }
  return (
    <span className="gmail-att-badge is-file" aria-hidden="true">
      <FileText size={11} strokeWidth={2.2} />
    </span>
  );
}

function DocumentSkeleton({ kind, ext }) {
  return (
    <div className="gmail-att-doc-placeholder">
      <div className="gmail-att-doc-sheet">
        <span className="gmail-att-doc-line is-title" />
        <span className="gmail-att-doc-line" />
        <span className="gmail-att-doc-line is-short" />
        <span className={`gmail-att-doc-pill is-${kind}`}>{ext}</span>
      </div>
    </div>
  );
}

export default function AttachmentPreviewCard({
  file,
  name: explicitName,
  onImageClick,
  onRename,
}) {
  const [pdfFailed, setPdfFailed] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const url = extractUrl(file);
  const initialName = explicitName || extractFileName(file);
  const [displayName, setDisplayName] = useState(initialName);

  useEffect(() => {
    setDisplayName(initialName);
  }, [initialName]);

  const name = displayName;
  const sizeLabel = formatBytes(typeof file === 'object' ? file?.size : null);
  const kind = fileKind(url, name);
  const ext = fileExtensionLabel(kind, name, url);

  if (!url) return null;

  async function handleRename(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!onRename || renaming) return;
    setRenaming(true);
    try {
      const nextName = await onRename(url, name);
      if (nextName) setDisplayName(nextName);
    } finally {
      setRenaming(false);
    }
  }

  function handleOpen() {
    if (kind === 'image' && onImageClick) {
      onImageClick({ src: url, alt: name });
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function handleDownload(event) {
    event.preventDefault();
    event.stopPropagation();
    if (downloading) return;
    setDownloading(true);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Download failed');
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = name || 'attachment';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    } catch {
      const a = document.createElement('a');
      a.href = url;
      a.download = name || 'attachment';
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div
      className="gmail-att-card"
      role="button"
      tabIndex={0}
      title={name}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleOpen();
        }
      }}
    >
      {/* Top thumbnail preview */}
      <div className="gmail-att-preview">
        {kind === 'image' && !imgFailed ? (
          <img
            src={url}
            alt={name}
            className="gmail-att-img"
            loading="lazy"
            onError={() => setImgFailed(true)}
          />
        ) : kind === 'pdf' && !pdfFailed ? (
          <div className="gmail-att-pdf-wrap">
            <Document
              file={url}
              loading={<DocumentSkeleton kind="pdf" ext="PDF" />}
              error={<DocumentSkeleton kind="pdf" ext="PDF" />}
              onLoadError={() => setPdfFailed(true)}
            >
              <Page
                pageNumber={1}
                width={180}
                renderTextLayer={false}
                renderAnnotationLayer={false}
                loading={<DocumentSkeleton kind="pdf" ext="PDF" />}
                error={<DocumentSkeleton kind="pdf" ext="PDF" />}
              />
            </Document>
          </div>
        ) : (
          <DocumentSkeleton kind={kind} ext={ext} />
        )}
      </div>

      {/* Default bottom strip (Gmail footer) */}
      <div className="gmail-att-footer">
        <FileTypeBadge kind={kind} />
        <span className="gmail-att-name">{name}</span>
      </div>

      {/* Gmail hover overlay with filename + Download action */}
      <div className="gmail-att-overlay">
        <div className="gmail-att-overlay-head">
          <FileTypeBadge kind={kind} />
          <div className="gmail-att-overlay-meta">
            <span className="gmail-att-overlay-name">{name}</span>
            <span className="gmail-att-overlay-sub">
              {ext}
              {sizeLabel ? ` · ${sizeLabel}` : ''}
            </span>
          </div>
        </div>

        <div className="gmail-att-overlay-actions">
          <button
            type="button"
            className="gmail-att-action-btn"
            onClick={handleDownload}
            disabled={downloading}
            title="Download"
            aria-label={`Download ${name}`}
          >
            <Download size={15} strokeWidth={2} />
          </button>
          {onRename ? (
            <button
              type="button"
              className="gmail-att-action-btn"
              onClick={handleRename}
              disabled={renaming}
              title="Rename"
              aria-label={`Rename ${name}`}
            >
              <Pencil size={14} strokeWidth={2} />
            </button>
          ) : null}
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="gmail-att-action-btn"
            onClick={(e) => e.stopPropagation()}
            title="Open in new tab"
            aria-label={`Open ${name} in new tab`}
          >
            <ExternalLink size={14} strokeWidth={2} />
          </a>
        </div>
      </div>
    </div>
  );
}

export function AttachmentPreviewGrid({ files = [], onImageClick, onRename }) {
  if (!files.length) return null;
  return (
    <div className="gmail-att-grid">
      {files.map((file, idx) => {
        const key = typeof file === 'string' ? `${file}-${idx}` : `${file?.url || idx}-${idx}`;
        return (
          <AttachmentPreviewCard
            key={key}
            file={file}
            onImageClick={onImageClick}
            onRename={onRename}
          />
        );
      })}
    </div>
  );
}
