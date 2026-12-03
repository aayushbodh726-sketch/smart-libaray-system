import React, { useState, useEffect, useRef, useCallback } from 'react';
import { BrowserMultiFormatReader, BrowserCodeReader, IScannerControls } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';
import { Book } from '../types';
import { playScannerSuccessBeep, playScannerErrorBeep } from '../utils/soundEffects';
import {
  generateBarcodeBars,
  decodeBarcodeFromImage,
  renderBarcodeToDataUrl,
  downloadBarcodePng,
  encodeBarcode,
} from '../utils/barcodeGenerator';
import { getDaysRemainingText } from '../utils/libraryUtils';
import {
  X,
  Camera,
  RefreshCw,
  CheckCircle2,
  Zap,
  Barcode,
  Search,
  BookOpen,
  Sparkles,
  Upload,
  Layers,
  Download,
  BookPlus,
  AlertCircle,
  Loader2,
} from 'lucide-react';

interface BarcodeScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  books: Book[];
  onOpenBookDetail: (book: Book) => void;
  onInitiateBorrow: (book: Book) => void;
  onReturnBook: (bookId: number) => void;
  onCatalogUnknownIsbn?: (isbn: string) => void;
}

export const BarcodeScannerModal: React.FC<BarcodeScannerModalProps> = ({
  isOpen,
  onClose,
  books,
  onOpenBookDetail,
  onInitiateBorrow,
  onReturnBook,
  onCatalogUnknownIsbn,
}) => {
  // Mode: 'webcam' for live camera stream, 'virtual' for simulated optical desk
  const [scannerMode, setScannerMode] = useState<'webcam' | 'virtual'>('webcam');
  const [cameraState, setCameraState] = useState<'requesting' | 'active' | 'fallback'>('requesting');
  const [manualIsbn, setManualIsbn] = useState('');
  const [scannedBook, setScannedBook] = useState<Book | null>(null);
  const [lastDecodedInfo, setLastDecodedInfo] = useState<{ code: string; format: string } | null>(null);
  const [unknownCode, setUnknownCode] = useState<string | null>(null);
  const [activeTrayBook, setActiveTrayBook] = useState<Book | null>(null);
  const [isScanningActive, setIsScanningActive] = useState(false);
  const [isDecodingImage, setIsDecodingImage] = useState(false);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [cameraNotice, setCameraNotice] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastScanTimestampRef = useRef<number>(0);
  const keyBufferRef = useRef<{ buffer: string; lastTime: number }>({ buffer: '', lastTime: 0 });

  // Stop camera media tracks and ZXing decoder safely
  const stopCamera = useCallback(() => {
    if (controlsRef.current) {
      try {
        controlsRef.current.stop();
      } catch {
        // Ignore stop errors
      }
      controlsRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // Match raw scanned code, ISBN-13, ISBN-10, call number, or ID to catalog book
  const findBookByCode = useCallback(
    (code: string): Book | undefined => {
      const trimmed = code.trim();
      const cleanCode = trimmed.replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
      if (!cleanCode) return undefined;

      // Exact ISBN / Call / ID match first
      const exact = books.find((b) => {
        const bookIsbn = (b.isbn || '').replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
        const bookCall = b.call.replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
        const bookId = String(b.id);
        const stjId = `stjude${bookId}`;
        const stjShort = `stj${bookId}`;

        return (
          (bookIsbn && bookIsbn === cleanCode) ||
          (bookIsbn && cleanCode.length >= 10 && bookIsbn.includes(cleanCode)) ||
          (bookIsbn && bookIsbn.length >= 10 && cleanCode.includes(bookIsbn)) ||
          bookCall === cleanCode ||
          bookId === cleanCode ||
          stjId === cleanCode ||
          stjShort === cleanCode
        );
      });

      if (exact) return exact;

      // ISBN-10 to ISBN-13 suffix match (last 9 core digits before check digit)
      if (/^\d{10,13}$/.test(cleanCode)) {
        const core = cleanCode.length === 13 ? cleanCode.slice(3, 12) : cleanCode.slice(0, 9);
        const isbn10Match = books.find((b) => {
          const bookDigits = (b.isbn || '').replace(/[^0-9]/g, '');
          return bookDigits.length >= 10 && bookDigits.includes(core);
        });
        if (isbn10Match) return isbn10Match;
      }

      // Title fallback (only for manual text searches >= 3 chars)
      if (trimmed.length >= 3 && !/^\d+$/.test(trimmed)) {
        return books.find((b) => b.title.toLowerCase().includes(trimmed.toLowerCase()));
      }

      return undefined;
    },
    [books]
  );

  // Process any scanned barcode or ISBN
  const handleProcessScannedCode = useCallback(
    (rawCode: string, formatLabel = 'BARCODE') => {
      const now = Date.now();
      if (now - lastScanTimestampRef.current < 700) return;
      lastScanTimestampRef.current = now;

      const found = findBookByCode(rawCode);

      if (found) {
        playScannerSuccessBeep();
        setUnknownCode(null);
        setCameraNotice(null);
        setLastDecodedInfo({ code: rawCode, format: formatLabel });
        setScannedBook(found);
        setIsScanningActive(false);
      } else {
        playScannerErrorBeep();
        setScannedBook(null);
        setIsScanningActive(false);
        setUnknownCode(rawCode);
        setCameraNotice(`Decoded "${rawCode}" (${formatLabel}), but no matching title is in the catalog.`);
      }
    },
    [findBookByCode]
  );

  // Start ZXing continuous live stream decoder
  const startZxingStreamDecoder = useCallback(
    async (stream: MediaStream) => {
      if (!videoRef.current) return;

      const hints = new Map();
      hints.set(DecodeHintType.TRY_HARDER, true);
      hints.set(DecodeHintType.POSSIBLE_FORMATS, [
        BarcodeFormat.EAN_13,
        BarcodeFormat.EAN_8,
        BarcodeFormat.UPC_A,
        BarcodeFormat.UPC_E,
        BarcodeFormat.CODE_128,
        BarcodeFormat.CODE_39,
        BarcodeFormat.ITF,
        BarcodeFormat.CODABAR,
        BarcodeFormat.QR_CODE,
      ]);

      const codeReader = new BrowserMultiFormatReader(hints, {
        delayBetweenScanAttempts: 200,
        delayBetweenScanSuccess: 1000,
      });

      try {
        const controls = await codeReader.decodeFromStream(stream, videoRef.current, (result) => {
          if (result && !scannedBook && !unknownCode) {
            const text = result.getText();
            const fmt = BarcodeFormat[result.getBarcodeFormat()] || 'BARCODE';
            handleProcessScannedCode(text, fmt);
          }
        });
        controlsRef.current = controls;
      } catch (err) {
        console.warn('ZXing stream decoder initialization warning:', err);
      }
    },
    [handleProcessScannedCode, scannedBook, unknownCode]
  );

  // Start live webcam with fallback to virtual desk
  const startCamera = useCallback(
    async (mode: 'environment' | 'user' = facingMode, deviceId?: string | null) => {
      stopCamera();
      setCameraState('requesting');
      setCameraNotice(null);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraState('fallback');
        setScannerMode('virtual');
        setCameraNotice('Camera hardware API not available in this browser. Switched to Virtual Optical Desk.');
        return;
      }

      try {
        let stream: MediaStream;
        const videoConstraints: MediaTrackConstraints = deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: mode, width: { ideal: 1280 }, height: { ideal: 720 } };

        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true });
        }

        streamRef.current = stream;

        // Enumerate available cameras for camera switcher
        try {
          const devices = await BrowserCodeReader.listVideoInputDevices();
          setCameraDevices(devices);
        } catch {
          // Ignore enumeration error
        }

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          setCameraState('active');
          setScannerMode('webcam');
          await startZxingStreamDecoder(stream);
        }
      } catch (err) {
        console.warn('Live camera stream unavailable:', err);
        stopCamera();
        setCameraState('fallback');
        setScannerMode('virtual');
        setCameraNotice(
          'Camera access blocked or unavailable. You can still upload a barcode photo, type/scan via USB scanner, or use the Virtual Optical Desk.'
        );
      }
    },
    [facingMode, startZxingStreamDecoder, stopCamera]
  );

  const switchToVirtualMode = (noticeMsg?: string) => {
    stopCamera();
    setCameraState('fallback');
    setScannerMode('virtual');
    if (noticeMsg) setCameraNotice(noticeMsg);
    if (!activeTrayBook && books.length > 0) {
      setActiveTrayBook(books[0]);
    }
  };

  // Flip / cycle webcam
  const handleSwitchCamera = () => {
    if (cameraDevices.length > 1) {
      const currentIdx = cameraDevices.findIndex((d) => d.deviceId === selectedDeviceId);
      const nextDevice = cameraDevices[(currentIdx + 1) % cameraDevices.length];
      setSelectedDeviceId(nextDevice.deviceId);
      startCamera(facingMode, nextDevice.deviceId);
    } else {
      const nextMode = facingMode === 'environment' ? 'user' : 'environment';
      setFacingMode(nextMode);
      startCamera(nextMode, null);
    }
  };

  // Laser scan a book on the virtual scanner tray using REAL barcode encoding + ZXing decoding!
  const handleScanTrayBook = async (book: Book) => {
    setActiveTrayBook(book);
    setIsScanningActive(true);
    setScannedBook(null);
    setUnknownCode(null);
    setCameraNotice(null);

    const rawIdentifier = book.isbn || `STJUDE-${book.id}`;
    const encoded = encodeBarcode(rawIdentifier);
    const barcodeImageUrl = renderBarcodeToDataUrl(rawIdentifier, book.title);

    setTimeout(async () => {
      try {
        const decodedText = await decodeBarcodeFromImage(barcodeImageUrl);
        if (decodedText) {
          handleProcessScannedCode(decodedText, encoded.format);
        } else {
          handleProcessScannedCode(rawIdentifier, encoded.format);
        }
      } catch {
        handleProcessScannedCode(rawIdentifier, encoded.format);
      }
    }, 450);
  };

  // Decode an actual uploaded image file (photo, screenshot, downloaded barcode PNG)
  const decodeUploadedFile = async (file: File) => {
    setIsDecodingImage(true);
    setIsScanningActive(true);
    setScannedBook(null);
    setUnknownCode(null);
    setCameraNotice(null);

    const objectUrl = URL.createObjectURL(file);
    try {
      const decoded = await decodeBarcodeFromImage(objectUrl);
      if (decoded) {
        const fmt = /^\d{13}$/.test(decoded) ? 'EAN_13' : 'BARCODE';
        handleProcessScannedCode(decoded, fmt);
      } else {
        playScannerErrorBeep();
        setIsScanningActive(false);
        setCameraNotice(
          `No readable barcode detected in "${file.name}". Ensure the barcode is sharp, uncropped, and has white margins.`
        );
      }
    } catch {
      playScannerErrorBeep();
      setIsScanningActive(false);
      setCameraNotice(`Could not read image "${file.name}". Please upload a valid PNG/JPG/WebP barcode image.`);
    } finally {
      URL.revokeObjectURL(objectUrl);
      setIsDecodingImage(false);
    }
  };

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      decodeUploadedFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith('image/')) {
      decodeUploadedFile(file);
    }
  };

  // Manual ISBN / Title submit
  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualIsbn.trim()) return;
    lastScanTimestampRef.current = 0; // Allow immediate manual submission
    handleProcessScannedCode(manualIsbn.trim(), 'MANUAL');
    setManualIsbn('');
  };

  // Support Hardware USB / Bluetooth Barcode Scanners (Keyboard Wedge mode)
  useEffect(() => {
    if (!isOpen) return;

    const handleGlobalKeyPress = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') {
        return;
      }

      const now = Date.now();
      if (now - keyBufferRef.current.lastTime > 120) {
        keyBufferRef.current.buffer = '';
      }
      keyBufferRef.current.lastTime = now;

      if (e.key === 'Enter') {
        if (keyBufferRef.current.buffer.length >= 4) {
          e.preventDefault();
          const code = keyBufferRef.current.buffer;
          keyBufferRef.current.buffer = '';
          lastScanTimestampRef.current = 0;
          handleProcessScannedCode(code, 'USB_SCANNER');
        }
        keyBufferRef.current.buffer = '';
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        keyBufferRef.current.buffer += e.key;
      }
    };

    window.addEventListener('keydown', handleGlobalKeyPress);
    return () => window.removeEventListener('keydown', handleGlobalKeyPress);
  }, [isOpen, handleProcessScannedCode]);

  // Toggle between webcam & virtual scanner modes
  const handleToggleMode = (mode: 'webcam' | 'virtual') => {
    setUnknownCode(null);
    if (mode === 'webcam') {
      startCamera(facingMode, selectedDeviceId);
    } else {
      switchToVirtualMode();
    }
  };

  // Lifecycle
  useEffect(() => {
    if (isOpen) {
      setScannedBook(null);
      setUnknownCode(null);
      setLastDecodedInfo(null);
      setIsScanningActive(false);
      if (!activeTrayBook && books.length > 0) {
        setActiveTrayBook(books[0]);
      }
      startCamera();
    } else {
      stopCamera();
    }

    return () => {
      stopCamera();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-[#151911]/85 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />

      <div className="relative z-10 w-full max-w-2xl bg-[#1F3A2E] text-[#EFE7D3] border-2 border-[#B8923F] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Top Header Bar */}
        <div className="px-5 py-3.5 border-b border-[#EFE7D3]/15 flex items-center justify-between bg-[#152922]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[#B8923F] text-[#152922] flex items-center justify-center font-bold">
              <Barcode className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-serif-display font-bold text-base sm:text-lg text-[#FAF5E8] leading-tight flex items-center gap-2">
                <span>Optical Barcode Scanner</span>
                <span className="text-[10px] font-mono-code px-2 py-0.5 rounded bg-[#B8923F]/20 text-[#B8923F] border border-[#B8923F]/40 font-semibold">
                  {scannerMode === 'webcam' ? 'LIVE ZXING CAM' : 'VIRTUAL DESK'}
                </span>
              </h3>
              <p className="text-[11px] font-mono-code text-[#EFE7D3]/70">
                Scan EAN-13 / ISBN / Code-128 via webcam, uploaded photo, USB gun, or virtual desk
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Mode Switcher Tabs */}
            <div className="inline-flex bg-[#1F3A2E] p-1 rounded-lg border border-[#EFE7D3]/20 text-xs font-mono-code">
              <button
                onClick={() => handleToggleMode('webcam')}
                className={`px-2.5 py-1 rounded transition-colors flex items-center gap-1 ${
                  scannerMode === 'webcam'
                    ? 'bg-[#B8923F] text-[#152922] font-semibold'
                    : 'text-[#EFE7D3]/70 hover:text-[#FAF5E8]'
                }`}
              >
                <Camera className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Webcam</span>
              </button>
              <button
                onClick={() => handleToggleMode('virtual')}
                className={`px-2.5 py-1 rounded transition-colors flex items-center gap-1 ${
                  scannerMode === 'virtual'
                    ? 'bg-[#B8923F] text-[#152922] font-semibold'
                    : 'text-[#EFE7D3]/70 hover:text-[#FAF5E8]'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Virtual Desk</span>
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-1.5 text-[#EFE7D3]/70 hover:text-[#FAF5E8] bg-[#1F3A2E] hover:bg-[#1F3A2E]/80 rounded-lg border border-[#EFE7D3]/20 transition-colors"
              title="Close scanner"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Notice Banner */}
        {cameraNotice && (
          <div className="bg-[#B8923F]/20 border-b border-[#B8923F]/40 px-4 py-2 text-xs font-mono-code text-[#FAF5E8] flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[#B8923F] shrink-0" />
              <span>{cameraNotice}</span>
            </span>
            <button
              onClick={() => setCameraNotice(null)}
              className="text-[#FAF5E8]/60 hover:text-[#FAF5E8] p-0.5 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Viewport Area (Supports Image Drag & Drop) */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={() => setIsDraggingFile(false)}
          onDrop={handleDrop}
          className={`relative bg-gradient-to-b from-[#101F18] via-[#152922] to-[#0E1A14] flex-1 min-h-[290px] sm:min-h-[330px] flex items-center justify-center overflow-hidden ${
            isDraggingFile ? 'ring-4 ring-inset ring-[#B8923F]' : ''
          }`}
        >
          {/* Live Video Feed (when in webcam mode) */}
          {scannerMode === 'webcam' && (
            <>
              <video
                ref={videoRef}
                playsInline
                muted
                className={`w-full h-full object-cover max-h-[340px] ${
                  cameraState === 'active' ? 'opacity-95' : 'hidden'
                }`}
              />

              {cameraState === 'requesting' && (
                <div className="flex flex-col items-center gap-2 text-xs font-mono-code text-[#EFE7D3]/80">
                  <Loader2 className="w-6 h-6 text-[#B8923F] animate-spin" />
                  <span>Starting optical camera & barcode reader...</span>
                </div>
              )}

              {/* Camera Controls Overlay (Flip / Retry / Upload) */}
              {cameraState === 'active' && (
                <div className="absolute top-3 right-3 z-10 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSwitchCamera}
                    className="px-2.5 py-1.5 bg-[#152922]/85 hover:bg-[#152922] text-[#FAF5E8] border border-white/20 rounded-lg text-[11px] font-mono-code flex items-center gap-1 shadow"
                    title="Switch camera"
                  >
                    <RefreshCw className="w-3 h-3 text-[#B8923F]" />
                    <span>Flip Cam</span>
                  </button>
                </div>
              )}
            </>
          )}

          {/* Virtual Desk Canvas */}
          {scannerMode === 'virtual' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-5 text-center select-none overflow-hidden">
              <div
                className="absolute inset-0 opacity-20 pointer-events-none"
                style={{
                  backgroundImage: `repeating-linear-gradient(45deg, #000 0, #000 2px, transparent 2px, transparent 12px)`,
                }}
              />

              {activeTrayBook && (
                <div
                  className={`relative z-10 bg-[#FAF5E8] text-[#23281F] rounded-xl p-4 sm:p-5 shadow-2xl border-2 border-[#B8923F] max-w-sm w-full transition-all duration-300 ${
                    isScanningActive ? 'ring-4 ring-red-500/50 scale-102' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 mb-1.5">
                    <span className="text-[10px] font-mono-code font-bold uppercase tracking-wider text-[#8C4A3B]">
                      {activeTrayBook.call}
                    </span>
                    <span
                      className={`text-[10px] font-mono-code font-bold px-2 py-0.5 rounded ${
                        activeTrayBook.out ? 'bg-[#8C4A3B]/15 text-[#8C4A3B]' : 'bg-[#4C7A5D]/15 text-[#4C7A5D]'
                      }`}
                    >
                      {activeTrayBook.out ? 'CHECKED OUT' : 'ON SHELF'}
                    </span>
                  </div>

                  <h4 className="font-serif-display font-bold text-base text-[#1F3A2E] leading-snug line-clamp-1">
                    {activeTrayBook.title}
                  </h4>
                  <p className="text-xs text-[#23281F]/70 line-clamp-1">
                    by {activeTrayBook.author} · {activeTrayBook.genre}
                  </p>

                  {/* Real ISO EAN-13 / Code-128 Barcode on the Book */}
                  <div
                    onClick={() => handleScanTrayBook(activeTrayBook)}
                    className="mt-3 bg-white p-2.5 rounded border border-[#23281F]/15 flex flex-col items-center shadow-xs cursor-pointer hover:border-[#B8923F]"
                    title="Click to optically scan this barcode"
                  >
                    <svg className="w-60 h-12" viewBox="0 0 260 42">
                      {generateBarcodeBars(activeTrayBook.isbn || `STJUDE-${activeTrayBook.id}`, 260).map((b, i) => (
                        <rect
                          key={i}
                          x={b.x}
                          y={2}
                          width={b.width}
                          height={38}
                          fill="#000000"
                        />
                      ))}
                    </svg>
                    <span className="font-mono-code text-[10px] text-[#23281F]/80 mt-0.5">
                      {encodeBarcode(activeTrayBook.isbn || `STJUDE-${activeTrayBook.id}`).format} ·{' '}
                      {activeTrayBook.isbn || `STJUDE-${activeTrayBook.id}`}
                    </span>
                  </div>

                  <div className="mt-2.5 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => handleScanTrayBook(activeTrayBook)}
                      className="flex-1 py-1.5 px-2.5 bg-[#1F3A2E] hover:bg-[#152922] text-[#FAF5E8] rounded text-[11px] font-mono-code font-semibold flex items-center justify-center gap-1 transition-colors"
                    >
                      <Zap className="w-3 h-3 text-[#B8923F]" />
                      <span>Scan Barcode</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadBarcodePng(
                          activeTrayBook.isbn || `STJUDE-${activeTrayBook.id}`,
                          activeTrayBook.title
                        )
                      }
                      className="py-1.5 px-2.5 bg-[#E4D9BE] hover:bg-[#d8cbb0] text-[#1F3A2E] rounded text-[11px] font-mono-code font-semibold flex items-center gap-1 transition-colors"
                      title="Download scannable PNG barcode image"
                    >
                      <Download className="w-3 h-3" />
                      <span>PNG</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Scanner Viewfinder Overlay (Webcam Mode or Active Scan) */}
          {(scannerMode === 'webcam' || isScanningActive) && !scannedBook && !unknownCode && (
            <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center p-4">
              <div className="relative w-[280px] sm:w-[360px] h-[165px] sm:h-[185px] border border-white/25 rounded-lg shadow-inner">
                <div className="absolute -top-1 -left-1 w-5 h-5 border-t-3 border-l-3 border-[#B8923F] rounded-tl-sm" />
                <div className="absolute -top-1 -right-1 w-5 h-5 border-t-3 border-r-3 border-[#B8923F] rounded-tr-sm" />
                <div className="absolute -bottom-1 -left-1 w-5 h-5 border-b-3 border-l-3 border-[#B8923F] rounded-bl-sm" />
                <div className="absolute -bottom-1 -right-1 w-5 h-5 border-b-3 border-r-3 border-[#B8923F] rounded-br-sm" />

                <div className="absolute inset-x-2 h-[2px] bg-gradient-to-r from-transparent via-[#FF3B30] to-transparent shadow-[0_0_10px_#FF3B30] animate-[bounce_1.8s_infinite]" />
              </div>

              <div className="mt-3 px-3 py-1 bg-[#152922]/90 backdrop-blur-xs rounded-full border border-white/10 text-[11px] font-mono-code text-[#EFE7D3]/90 flex items-center gap-1.5 shadow">
                {isDecodingImage ? (
                  <>
                    <Loader2 className="w-3 h-3 text-[#B8923F] animate-spin" />
                    <span>Decoding barcode from uploaded image...</span>
                  </>
                ) : (
                  <>
                    <Zap className="w-3 h-3 text-[#B8923F]" />
                    <span>
                      {scannerMode === 'webcam'
                        ? 'Hold ISBN barcode steady inside the frame (or drop image)'
                        : 'Scanning optical barcode...'}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Unknown Barcode Scanned Popup (Offers 1-click Cataloging!) */}
          {unknownCode && !scannedBook && (
            <div className="absolute inset-0 bg-[#151911]/92 backdrop-blur-xs flex items-center justify-center p-4 z-20 animate-in fade-in zoom-in-95 duration-200">
              <div className="bg-[#FAF5E8] text-[#23281F] w-full max-w-md rounded-xl p-5 shadow-2xl border-2 border-[#B8923F]">
                <div className="flex items-center gap-2 text-[#8C4A3B] pb-2.5 border-b border-[#23281F]/15 mb-3">
                  <AlertCircle className="w-5 h-5" />
                  <span className="font-mono-code text-xs font-bold uppercase tracking-wider">
                    Barcode Decoded · Not Yet in Catalog
                  </span>
                </div>

                <p className="text-xs text-[#23281F]/80 mb-2">
                  The optical scanner successfully decoded the following barcode, which does not match any existing record:
                </p>

                <div className="bg-white p-3 rounded border border-[#23281F]/20 text-center font-mono-code font-bold text-base text-[#1F3A2E] tracking-widest mb-4">
                  {unknownCode}
                </div>

                <div className="flex flex-col gap-2">
                  {onCatalogUnknownIsbn && (
                    <button
                      type="button"
                      onClick={() => {
                        onCatalogUnknownIsbn(unknownCode);
                        onClose();
                      }}
                      className="w-full py-2.5 px-4 bg-[#1F3A2E] hover:bg-[#152922] text-[#FAF5E8] font-semibold text-xs tracking-wider uppercase rounded shadow flex items-center justify-center gap-2"
                    >
                      <BookPlus className="w-4 h-4 text-[#B8923F]" />
                      <span>Catalog New Book with ISBN {unknownCode}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setUnknownCode(null)}
                    className="w-full py-2 px-3 bg-[#E4D9BE] hover:bg-[#d8cbb0] text-[#1F3A2E] font-mono-code text-xs font-semibold rounded"
                  >
                    ← Try Another Barcode
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Scanned Book Success Popup */}
          {scannedBook && (
            <div className="absolute inset-0 bg-[#151911]/92 backdrop-blur-xs flex items-center justify-center p-4 z-20 animate-in fade-in zoom-in-95 duration-200">
              <div className="bg-[#FAF5E8] text-[#23281F] w-full max-w-md rounded-xl p-5 shadow-2xl border-2 border-[#B8923F]">
                <div className="flex items-center justify-between pb-2.5 border-b border-[#23281F]/15 mb-3">
                  <div className="flex items-center gap-2 text-[#4C7A5D]">
                    <CheckCircle2 className="w-5 h-5 text-[#4C7A5D]" />
                    <span className="font-mono-code text-xs font-bold uppercase tracking-wider">
                      {lastDecodedInfo?.format || 'BARCODE'} Verified · Matched
                    </span>
                  </div>
                  <span className="font-mono-code text-xs text-[#8C4A3B] font-bold">
                    {scannedBook.call}
                  </span>
                </div>

                <h4 className="font-serif-display font-bold text-xl text-[#1F3A2E] leading-snug">
                  {scannedBook.title}
                </h4>
                <p className="text-xs text-[#23281F]/70 mt-0.5">
                  by {scannedBook.author} · <span className="font-semibold text-[#1F3A2E]">{scannedBook.genre}</span>
                </p>

                {/* Scanned Barcode graphic */}
                <div className="my-3 bg-white p-2.5 rounded border border-[#23281F]/15 flex flex-col items-center">
                  <svg className="w-56 h-12" viewBox="0 0 260 45">
                    {generateBarcodeBars(scannedBook.isbn || `STJUDE-${scannedBook.id}`, 260).map((b, i) => (
                      <rect
                        key={i}
                        x={b.x}
                        y={2}
                        width={b.width}
                        height={40}
                        fill="#000000"
                      />
                    ))}
                  </svg>
                  <span className="font-mono-code text-[11px] text-[#23281F]/80 tracking-widest mt-1">
                    ISBN {scannedBook.isbn || `STJUDE-${scannedBook.id}`}
                  </span>
                </div>

                {/* Circulation status */}
                <div className="bg-[#EFE7D3]/60 p-2.5 rounded border border-[#23281F]/10 mb-4 flex items-center justify-between text-xs">
                  <div>
                    <span className="text-[#23281F]/60 font-mono-code">Status: </span>
                    {scannedBook.out ? (
                      <span className="font-bold text-[#8C4A3B]">
                        Checked Out ({getDaysRemainingText(scannedBook).text})
                      </span>
                    ) : (
                      <span className="font-bold text-[#4C7A5D]">
                        Available ({scannedBook.shelfLocation || 'Stack 1'})
                      </span>
                    )}
                  </div>
                  {scannedBook.out && scannedBook.borrower && (
                    <span className="text-[11px] text-[#23281F]/70 truncate max-w-[140px]">
                      {scannedBook.borrower}
                    </span>
                  )}
                </div>

                {/* Actions */}
                <div className="space-y-2">
                  <div className="flex gap-2">
                    {scannedBook.out ? (
                      <button
                        onClick={() => {
                          onReturnBook(scannedBook.id);
                          setScannedBook((prev) => (prev ? { ...prev, out: false } : null));
                        }}
                        className="flex-1 py-2.5 px-3 bg-[#8C4A3B] hover:bg-[#723a2d] text-white font-semibold text-xs tracking-wider uppercase rounded shadow transition-colors"
                      >
                        Check In / Return Book
                      </button>
                    ) : (
                      <button
                        onClick={() => {
                          onInitiateBorrow(scannedBook);
                          onClose();
                        }}
                        className="flex-1 py-2.5 px-3 bg-[#1F3A2E] hover:bg-[#152922] text-[#FAF5E8] font-semibold text-xs tracking-wider uppercase rounded shadow transition-colors flex items-center justify-center gap-1.5"
                      >
                        <Zap className="w-3.5 h-3.5 text-[#B8923F]" />
                        <span>Issue Loan / Check Out</span>
                      </button>
                    )}

                    <button
                      onClick={() => {
                        onOpenBookDetail(scannedBook);
                        onClose();
                      }}
                      className="py-2.5 px-3 bg-[#E4D9BE] hover:bg-[#d8cbb0] text-[#1F3A2E] font-semibold text-xs rounded border border-[#23281F]/20 transition-colors flex items-center gap-1"
                      title="Open complete archival card"
                    >
                      <BookOpen className="w-3.5 h-3.5" />
                      <span>Card</span>
                    </button>
                  </div>

                  <button
                    onClick={() => {
                      setScannedBook(null);
                      setUnknownCode(null);
                    }}
                    className="w-full py-1.5 text-center text-xs font-mono-code text-[#23281F]/60 hover:text-[#1F3A2E] transition-colors"
                  >
                    ← Scan another book barcode
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Tray & Controls */}
        <div className="p-4 bg-[#152922] border-t border-[#EFE7D3]/15 space-y-3.5">
          {/* Quick-Pick Book Tray + Real Photo Upload */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-mono-code text-[#B8923F] font-semibold flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Catalog Barcodes (Click to Place & Scan):</span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-2.5 py-1 bg-[#B8923F]/20 hover:bg-[#B8923F]/35 text-[#E8C872] border border-[#B8923F]/40 rounded text-[11px] font-mono-code font-semibold flex items-center gap-1.5 transition-colors"
                  title="Upload a photo or screenshot of a book barcode to decode it"
                >
                  <Upload className="w-3 h-3" />
                  <span>Upload Barcode Photo</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handlePhotoUpload}
                  className="hidden"
                />
              </div>
            </div>

            <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
              {books.map((book) => (
                <button
                  key={book.id}
                  onClick={() => {
                    if (scannerMode === 'webcam') {
                      setScannerMode('virtual');
                      stopCamera();
                    }
                    handleScanTrayBook(book);
                  }}
                  className={`shrink-0 text-left rounded-lg p-2 transition-all w-44 group border ${
                    activeTrayBook?.id === book.id
                      ? 'bg-[#2E4A3B] border-[#B8923F] shadow-sm'
                      : 'bg-[#1F3A2E] hover:bg-[#28493b] border-[#EFE7D3]/15 hover:border-[#B8923F]/50'
                  }`}
                >
                  <div className="font-serif-display font-semibold text-xs text-[#FAF5E8] truncate group-hover:text-[#B8923F]">
                    {book.title}
                  </div>
                  <div className="flex items-center justify-between mt-1 text-[10px] font-mono-code text-[#EFE7D3]/60">
                    <span className="truncate">{book.isbn || book.call}</span>
                    <span className={book.out ? 'text-[#8C4A3B]' : 'text-[#4C7A5D]'}>
                      {book.out ? '● OUT' : '● AVAIL'}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Manual Input / Hardware Scanner Form */}
          <form onSubmit={handleManualSubmit} className="flex gap-2 pt-1 border-t border-[#EFE7D3]/10">
            <div className="relative flex-1">
              <input
                type="text"
                value={manualIsbn}
                onChange={(e) => setManualIsbn(e.target.value)}
                placeholder="Scan with USB gun or enter ISBN / Call No. (e.g. 978-0132350884)…"
                className="w-full bg-[#1F3A2E] border border-[#EFE7D3]/20 rounded-lg px-3.5 py-2 text-xs font-mono-code text-[#FAF5E8] placeholder-[#EFE7D3]/40 focus:outline-none focus:border-[#B8923F]"
              />
            </div>
            <button
              type="submit"
              className="px-4 py-2 bg-[#B8923F] hover:bg-[#a88233] text-[#152922] font-semibold text-xs font-mono-code rounded-lg transition-colors flex items-center gap-1.5"
            >
              <Search className="w-3.5 h-3.5" />
              <span>Lookup</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
