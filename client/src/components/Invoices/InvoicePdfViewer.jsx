import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Printer,
  Share2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Document, Page, pdfjs } from 'react-pdf';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import api from '../../api/client';
import { appPrompt } from '../dialog';
import { isStoredMediaUrl, mediaUrl } from '../../utils/mediaUrl';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

function isRemoteHttpUrl(value) {
  return typeof value === 'string' && (/^https?:\/\//i.test(value) || isStoredMediaUrl(value));
}

const IMAGE_EXT_RE = /\.(png|jpe?g|jfif|gif|webp|bmp|svg|tiff?|heic|heif)$/i;

function isImageMime(type) {
  return /^image\//i.test(String(type || ''));
}

function isPdfMime(type) {
  return /(application\/pdf|application\/x-pdf|text\/pdf|\bpdf\b)/i.test(String(type || ''));
}

function isGenericMime(type) {
  const value = String(type || '').toLowerCase();
  return (
    !value ||
    value === 'application/octet-stream' ||
    value === 'binary/octet-stream' ||
    value.startsWith('application/octet-stream')
  );
}

function guessKindFromUrl(url) {
  const path = String(url || '').split('?')[0].toLowerCase();
  if (IMAGE_EXT_RE.test(path)) return 'image';
  if (/\.pdf$/i.test(path)) return 'pdf';
  return null;
}

function detectMediaKind(mime, url, fileName) {
  if (isImageMime(mime)) return 'image';
  const fromName = guessKindFromUrl(fileName) || guessKindFromUrl(url);
  // Prefer filename/URL when storage/proxy reports a generic or wrong PDF type for images.
  if (fromName === 'image') return 'image';
  if (!isGenericMime(mime) && isPdfMime(mime)) return 'pdf';
  return fromName || 'pdf';
}

export default function InvoicePdfViewer({
  file,
  fileName = '',
  title = 'Invoice',
  heading = 'Source file',
  emptyTitle = 'No file yet',
  emptyDescription = 'Upload an invoice PDF or image (JPG, PNG, etc.) to preview it here.',
  emptyActionLabel,
  onEmptyAction,
  loading: externalLoading = false,
}) {
  const pdfPanelRef = useRef(null);
  const pdfScrollRef = useRef(null);
  const panRef = useRef({ x: 0, y: 0 });
  const dragRef = useRef({ active: false, startX: 0, startY: 0, panX: 0, panY: 0 });

  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [pdfWidth, setPdfWidth] = useState(null);
  const [numPages, setNumPages] = useState(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [actionMessage, setActionMessage] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [resolvedFile, setResolvedFile] = useState(null);
  const [mediaKind, setMediaKind] = useState('pdf');
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState(null);

  const isImage = mediaKind === 'image';

  const onDocLoad = useCallback(({ numPages: next }) => {
    setNumPages(next);
    setPageNumber(1);
  }, []);

  const pdfContainerRef = useCallback((node) => {
    pdfScrollRef.current = node;
    if (node) setPdfWidth(Math.max(240, node.getBoundingClientRect().width - 48));
  }, []);

  // Remote Supabase URLs often open in a new tab but fail in react-pdf (CORS).
  // Fetch through our API and feed a blob: URL to the viewer.
  useEffect(() => {
    let cancelled = false;
    let objectUrl = null;

    async function resolveFile() {
      setResolveError(null);
      setNumPages(null);
      setPageNumber(1);

      if (!file) {
        setResolvedFile(null);
        setMediaKind('pdf');
        setResolving(false);
        return;
      }

      if (!isRemoteHttpUrl(file)) {
        setResolving(true);
        setResolvedFile(null);
        try {
          let kind = detectMediaKind('', file, fileName);
          if (typeof file === 'string' && file.startsWith('blob:')) {
            const blob = await fetch(file).then((r) => r.blob());
            if (cancelled) return;
            kind = detectMediaKind(blob.type, file, fileName);
          } else if (typeof File !== 'undefined' && file instanceof File) {
            kind = detectMediaKind(file.type, file.name, fileName);
          } else if (typeof Blob !== 'undefined' && file instanceof Blob) {
            kind = detectMediaKind(file.type, fileName);
          }
          if (cancelled) return;
          setMediaKind(kind);
          setResolvedFile(file);
          if (kind === 'image') {
            setNumPages(1);
            setPageNumber(1);
          }
        } catch (err) {
          console.error('Invoice local file load failed', err);
          if (!cancelled) {
            setResolveError(err.message || 'Failed to load file');
            setResolvedFile(null);
          }
        } finally {
          if (!cancelled) setResolving(false);
        }
        return;
      }

      setResolving(true);
      setResolvedFile(null);
      try {
        const { data, headers } = await api.get('/media/proxy', {
          params: { url: file },
          responseType: 'blob',
          timeout: 120000,
        });
        if (cancelled) return;
        const contentType = String(headers?.['content-type'] || data?.type || '');
        if (/json|text\/html/i.test(contentType)) {
          let message = 'File proxy returned an error response';
          try {
            const text = await data.text();
            const parsed = JSON.parse(text);
            if (parsed?.error) message = parsed.error;
          } catch {
            /* keep message */
          }
          throw new Error(message);
        }
        const kind = detectMediaKind(contentType, file, fileName);
        objectUrl = URL.createObjectURL(
          data instanceof Blob && data.type
            ? data
            : new Blob([data], {
                type: kind === 'image' ? 'image/jpeg' : contentType || 'application/pdf',
              }),
        );
        setMediaKind(kind);
        setResolvedFile(objectUrl);
        if (kind === 'image') {
          setNumPages(1);
          setPageNumber(1);
        }
      } catch (err) {
        console.error('Invoice file proxy load failed', err);
        if (cancelled) return;
        let message = err.message || 'Failed to load file';
        const data = err?.response?.data;
        if (data instanceof Blob) {
          try {
            const text = await data.text();
            const parsed = JSON.parse(text);
            if (parsed?.error) message = parsed.error;
          } catch {
            /* keep message */
          }
        } else if (data?.error) {
          message = data.error;
        }
        setResolveError(message);
        setResolvedFile(null);
      } finally {
        if (!cancelled) setResolving(false);
      }
    }

    resolveFile();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, fileName]);

  const startDrag = useCallback((clientX, clientY) => {
    dragRef.current = {
      active: true,
      startX: clientX,
      startY: clientY,
      panX: panRef.current.x,
      panY: panRef.current.y,
    };
    setIsDragging(true);
  }, []);

  const moveDrag = useCallback((clientX, clientY) => {
    if (!dragRef.current.active) return;
    setPan({
      x: dragRef.current.panX + (clientX - dragRef.current.startX),
      y: dragRef.current.panY + (clientY - dragRef.current.startY),
    });
  }, []);

  const endDrag = useCallback(() => {
    dragRef.current.active = false;
    setIsDragging(false);
  }, []);

  useEffect(() => {
    panRef.current = pan;
  }, [pan]);

  useEffect(() => {
    setPan({ x: 0, y: 0 });
  }, [scale, pageNumber, resolvedFile]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === pdfPanelRef.current);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!actionMessage) return undefined;
    const timer = setTimeout(() => setActionMessage(''), 2500);
    return () => clearTimeout(timer);
  }, [actionMessage]);

  useEffect(() => {
    if (!isDragging) return undefined;
    const onMouseMove = (e) => moveDrag(e.clientX, e.clientY);
    const onMouseUp = () => endDrag();
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [isDragging, moveDrag, endDrag]);

  const printUrl = (url) => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      window.open(url, '_blank');
      setActionMessage('Opened file in a new tab — use Ctrl+P to print');
      return;
    }

    if (isImage) {
      printWindow.document.write(
        `<html><head><title>${title}</title></head><body style="margin:0;display:flex;justify-content:center;align-items:flex-start;background:#fff;">` +
          `<img src="${url}" style="max-width:100%;height:auto;" onload="window.focus();window.print();" />` +
          `</body></html>`
      );
      printWindow.document.close();
      return;
    }

    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:none;';
    iframe.src = url;
    document.body.appendChild(iframe);

    const cleanup = () => {
      if (iframe.parentNode) document.body.removeChild(iframe);
      if (url.startsWith('blob:') && url !== resolvedFile && url !== file) {
        URL.revokeObjectURL(url);
      }
    };

    iframe.onload = () => {
      setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } catch {
          window.open(mediaUrl(file), '_blank');
          setActionMessage('Opened file in a new tab — use Ctrl+P to print');
        }
        setTimeout(cleanup, 1000);
      }, 300);
    };

    iframe.onerror = () => {
      cleanup();
      window.open(mediaUrl(file), '_blank');
      setActionMessage('Opened file in a new tab — use Ctrl+P to print');
    };
  };

  const handlePrint = async () => {
    if (!resolvedFile && !file) return;
    if (resolvedFile && String(resolvedFile).startsWith('blob:')) {
      printUrl(resolvedFile);
      return;
    }
    try {
      const response = await fetch(mediaUrl(file));
      if (!response.ok) throw new Error('fetch failed');
      const blob = await response.blob();
      printUrl(URL.createObjectURL(blob));
    } catch {
      printUrl(mediaUrl(file));
    }
  };

  const handleShare = async () => {
    if (!file || String(file).startsWith('blob:')) {
      setActionMessage('Download the file to share a stored copy');
      return;
    }
    // Stored files need a login, so share the page that shows them rather than a tokenised link.
    const shareUrl = isStoredMediaUrl(file) ? window.location.href : file;
    const shareData = { title, text: title, url: shareUrl };
    try {
      if (navigator.share && (!navigator.canShare || navigator.canShare(shareData))) {
        await navigator.share(shareData);
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      setActionMessage('Link copied to clipboard');
    } catch {
      await appPrompt({
        title: 'Copy invoice link',
        message: 'Select and copy the link below.',
        defaultValue: shareUrl,
        readOnly: true,
        confirmLabel: 'Close',
      });
    }
  };

  const handleFullscreen = async () => {
    const panel = pdfPanelRef.current;
    if (!panel) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await panel.requestFullscreen();
    } catch (err) {
      console.error('Fullscreen failed', err);
      setActionMessage('Fullscreen is not supported in this browser');
    }
  };

  const showEmpty = !file && !externalLoading;
  const showLoading = externalLoading || resolving || (file && !resolvedFile && !resolveError);

  return (
    <div
      ref={pdfPanelRef}
      className={`invoice-pdf-panel${isFullscreen ? ' is-fullscreen' : ''}`}
    >
      {heading || file ? (
        <div className="invoice-pdf-head">
          {heading ? <h2 className="invoice-pdf-heading">{heading}</h2> : <span />}
          {file ? (
            <div className="invoice-pdf-head-actions" role="toolbar" aria-label="File actions">
              <button
                type="button"
                className="invoice-pdf-icon-btn"
                onClick={handlePrint}
                aria-label="Print"
              >
                <Printer size={15} />
              </button>
              <button
                type="button"
                className="invoice-pdf-icon-btn"
                onClick={handleShare}
                aria-label="Share"
              >
                <Share2 size={15} />
              </button>
              <button
                type="button"
                className="invoice-pdf-icon-btn"
                onClick={handleFullscreen}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              >
                {isFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="invoice-pdf-toolbar">
        <div className="invoice-pdf-toolbar-group">
          <button
            type="button"
            className="invoice-pdf-icon-btn"
            onClick={() => setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)))}
            aria-label="Zoom out"
            disabled={!resolvedFile}
          >
            <ZoomOut size={15} />
          </button>
          <span className="invoice-pdf-toolbar-label">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            className="invoice-pdf-icon-btn"
            onClick={() => setScale((s) => Math.min(2.5, +(s + 0.25).toFixed(2)))}
            aria-label="Zoom in"
            disabled={!resolvedFile}
          >
            <ZoomIn size={15} />
          </button>
        </div>
        <div className="invoice-pdf-toolbar-group invoice-pdf-toolbar-pages">
          <button
            type="button"
            className="invoice-pdf-icon-btn"
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
            disabled={!resolvedFile || isImage || pageNumber <= 1}
            aria-label="Previous page"
          >
            <ChevronLeft size={15} />
          </button>
          <span className="invoice-pdf-toolbar-label invoice-pdf-toolbar-label-wide">
            {isImage ? 'Image' : `Page ${pageNumber} of ${numPages ?? '…'}`}
          </span>
          <button
            type="button"
            className="invoice-pdf-icon-btn"
            onClick={() => setPageNumber((p) => Math.min(numPages || 1, p + 1))}
            disabled={!resolvedFile || isImage || !numPages || pageNumber >= numPages}
            aria-label="Next page"
          >
            <ChevronRight size={15} />
          </button>
        </div>
      </div>

      <div
        ref={pdfContainerRef}
        className="invoice-pdf-area"
        style={{ cursor: resolvedFile ? (isDragging ? 'grabbing' : 'grab') : 'default' }}
        onMouseDown={(e) => {
          if (!resolvedFile || e.button !== 0 || e.target.closest('button, a, input')) return;
          e.preventDefault();
          startDrag(e.clientX, e.clientY);
        }}
        onTouchStart={(e) => {
          if (!resolvedFile || e.target.closest('button, a, input')) return;
          const touch = e.touches[0];
          if (!touch) return;
          startDrag(touch.clientX, touch.clientY);
        }}
        onTouchMove={(e) => {
          const touch = e.touches[0];
          if (!touch) return;
          e.preventDefault();
          moveDrag(touch.clientX, touch.clientY);
        }}
        onTouchEnd={endDrag}
        onTouchCancel={endDrag}
      >
        {showEmpty ? (
          <div className="invoice-pdf-empty">
            <p className="invoice-pdf-empty-title">{emptyTitle}</p>
            <p className="invoice-pdf-empty-desc">{emptyDescription}</p>
            {emptyActionLabel && onEmptyAction ? (
              <button type="button" className="mes-btn mes-btn-primary" onClick={onEmptyAction}>
                {emptyActionLabel}
              </button>
            ) : null}
          </div>
        ) : showLoading ? (
          <div className="invoice-pdf-placeholder">Loading file…</div>
        ) : resolveError && !resolvedFile ? (
          <div className="invoice-pdf-placeholder">
            Failed to load file.
            {resolveError ? ` (${resolveError})` : ''}
          </div>
        ) : (
          <div
            className="invoice-pdf-canvas"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px)` }}
          >
            <div
              className="invoice-pdf-zoom"
              style={{ transform: `scale(${scale})` }}
            >
              {isImage ? (
                <img
                  src={resolvedFile}
                  alt={title}
                  className="invoice-pdf-image"
                  style={{
                    width: pdfWidth ? `${pdfWidth}px` : '100%',
                    height: 'auto',
                    display: 'block',
                    maxWidth: 'none',
                    userSelect: 'none',
                    pointerEvents: 'none',
                  }}
                  draggable={false}
                  onLoad={() => {
                    setNumPages(1);
                    setPageNumber(1);
                  }}
                  onError={() => {
                    setResolveError('Unable to display this image');
                    setResolvedFile(null);
                  }}
                />
              ) : (
                <Document
                  file={resolvedFile}
                  onLoadSuccess={onDocLoad}
                  loading={<div className="invoice-pdf-placeholder">Loading…</div>}
                  error={
                    <div className="invoice-pdf-placeholder">
                      Failed to load PDF.
                      {resolveError ? ` (${resolveError})` : ''}
                    </div>
                  }
                >
                  {pdfWidth ? (
                    <Page
                      pageNumber={pageNumber}
                      width={pdfWidth}
                      renderTextLayer
                      renderAnnotationLayer
                    />
                  ) : null}
                </Document>
              )}
            </div>
          </div>
        )}

        {actionMessage ? (
          <div className="invoice-pdf-toast" role="status">
            {actionMessage}
          </div>
        ) : null}
      </div>
    </div>
  );
}
