import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera, Keyboard, X } from 'lucide-react';

interface DetectedBarcode {
  rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect: (source: ImageBitmapSource) => Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
}

export function BarcodeScannerModal({
  title = 'Scan Barcode / SKU',
  onDetected,
  onClose,
}: {
  title?: string;
  onDetected: (barcode: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const detectedRef = useRef(false);

  const [cameraError, setCameraError] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [manualCode, setManualCode] = useState('');

  useEffect(() => {
    let cancelled = false;

    async function startCamera() {
      const win = window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor };
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera access is unavailable in this browser. Enter or scan with a USB barcode reader below.');
        return;
      }

      if (!win.BarcodeDetector) {
        setCameraError(
          'Live camera barcode detection is unavailable in this browser. Use a USB/Bluetooth scanner or type the barcode below.'
        );
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setCameraActive(true);

        const detector = new win.BarcodeDetector({
          formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'],
        });

        const scanFrame = async () => {
          if (cancelled || detectedRef.current) return;
          const video = videoRef.current;
          if (video && video.readyState >= 2) {
            try {
              const codes = await detector.detect(video);
              const hit = codes.find((c) => typeof c.rawValue === 'string' && c.rawValue.trim().length > 0);
              if (hit?.rawValue) {
                detectedRef.current = true;
                onDetected(hit.rawValue.trim());
                return;
              }
            } catch {
              // Ignore single-frame detection errors and continue scanning
            }
          }
          rafRef.current = requestAnimationFrame(() => {
            void scanFrame();
          });
        };

        rafRef.current = requestAnimationFrame(() => {
          void scanFrame();
        });
      } catch (err) {
        setCameraError(
          err instanceof Error
            ? `Camera could not start (${err.message}). Type or scan the barcode manually below.`
            : 'Camera unavailable. Type or scan the barcode manually below.'
        );
      }
    }

    void startCamera();

    return () => {
      cancelled = true;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [onDetected]);

  function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = manualCode.trim();
    if (!cleaned) return;
    onDetected(cleaned);
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 no-print">
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-5 shadow-lg space-y-4">
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2 font-semibold text-slate-900">
            <Camera className="h-4 w-4 text-blue-800" />
            <span>{title}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            aria-label="Close scanner"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="rounded-lg overflow-hidden bg-slate-950 aspect-video flex items-center justify-center relative">
          <video ref={videoRef} className="w-full h-full object-cover" muted playsInline />
          {!cameraActive && !cameraError && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-300">
              Starting camera...
            </div>
          )}
          {cameraActive && (
            <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-0.5 bg-emerald-400/80 pointer-events-none" />
          )}
        </div>

        {cameraError && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {cameraError}
          </div>
        )}

        <form onSubmit={handleManualSubmit} className="space-y-2 pt-1 border-t border-slate-100">
          <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
            <Keyboard className="h-3.5 w-3.5 text-slate-500" />
            <span>Manual / USB Barcode Input</span>
          </label>
          <div className="flex gap-2">
            <input
              autoFocus
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              placeholder="e.g. 8901058000290"
              className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
            />
            <button
              type="submit"
              className="px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer whitespace-nowrap"
            >
              Use Code
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
