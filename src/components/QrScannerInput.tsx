import { createSignal, onCleanup, Show, type Component } from 'solid-js';
import { decodeQrFromRgba } from '../crypto/pureQrDecoder';
import { Nt98Icon } from './Nt98Icons';

export interface QrScannerInputProps {
  /** Called with the exact decoded QR payload string (preserving query params and `#rk=...` fragments). */
  onScan: (decodedValue: string) => void;
  /** Optional prefix / validator to reject unrelated QR codes with a helpful message. */
  validate?: (decodedValue: string) => boolean;
  /** Optional label for invalid QR feedback (e.g. "nt98-pair://v1" or "nt98-xfer://v1"). */
  expectedFormatLabel?: string;
  /** Compact mobile-friendly touch sizing. */
  mobile?: boolean;
  /** Optional testid prefix. */
  testIdPrefix?: string;
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

function getNativeBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof globalThis === 'undefined') return null;
  const ctor = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

export function isNativeQrDetectorSupported(): boolean {
  return getNativeBarcodeDetectorCtor() !== null;
}

export function isUniversalQrDecoderSupported(): boolean {
  return true;
}

const MAX_PURE_QR_DECODE_DIM = 960;
let sharedDecodeCanvas: HTMLCanvasElement | null = null;
let sharedDecodeCtx: CanvasRenderingContext2D | null = null;

function extractRgbaFromSource(
  source: ImageBitmapSource,
): { data: Uint8ClampedArray; width: number; height: number } | null {
  // Direct ImageData fast path (also enables pure Node/headless testing without DOM canvas)
  if (
    source &&
    typeof source === 'object' &&
    'data' in source &&
    'width' in source &&
    'height' in source &&
    source.data instanceof Uint8ClampedArray
  ) {
    return {
      data: source.data,
      width: Number(source.width) || 0,
      height: Number(source.height) || 0,
    };
  }

  if (typeof document === 'undefined') return null;

  const anySrc = source as unknown as {
    videoWidth?: number;
    videoHeight?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    width?: number;
    height?: number;
  };
  const srcW = Number(anySrc?.videoWidth || anySrc?.naturalWidth || anySrc?.width || 0);
  const srcH = Number(anySrc?.videoHeight || anySrc?.naturalHeight || anySrc?.height || 0);
  if (srcW < 21 || srcH < 21) return null;

  const maxSide = Math.max(srcW, srcH);
  const scale = maxSide > MAX_PURE_QR_DECODE_DIM ? MAX_PURE_QR_DECODE_DIM / maxSide : 1;
  const targetW = Math.max(21, Math.round(srcW * scale));
  const targetH = Math.max(21, Math.round(srcH * scale));

  if (!sharedDecodeCanvas) {
    sharedDecodeCanvas = document.createElement('canvas');
    sharedDecodeCtx = sharedDecodeCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!sharedDecodeCtx) return null;

  if (sharedDecodeCanvas.width !== targetW) sharedDecodeCanvas.width = targetW;
  if (sharedDecodeCanvas.height !== targetH) sharedDecodeCanvas.height = targetH;

  sharedDecodeCtx.imageSmoothingEnabled = scale < 1;
  sharedDecodeCtx.drawImage(source as CanvasImageSource, 0, 0, targetW, targetH);
  const imgData = sharedDecodeCtx.getImageData(0, 0, targetW, targetH);
  return { data: imgData.data, width: imgData.width, height: imgData.height };
}

export async function decodeQrFromImageSource(source: ImageBitmapSource): Promise<string | null> {
  const Ctor = getNativeBarcodeDetectorCtor();
  if (Ctor) {
    try {
      const detector = new Ctor({ formats: ['qr_code'] });
      const results = await detector.detect(source);
      for (const item of results) {
        const raw = typeof item?.rawValue === 'string' ? item.rawValue.trim() : '';
        if (raw.length > 0) return raw;
      }
    } catch {
      // Native BarcodeDetector unavailable/failed for this source — fall through to pure-TS decoder
    }
  }

  // Universal zero-dependency pure-TS ISO/IEC 18004 decoder (works on macOS WKWebView, Linux WebKitGTK, Windows, Android)
  const rgba = extractRgbaFromSource(source);
  if (!rgba || rgba.width < 21 || rgba.height < 21) return null;
  const decoded = decodeQrFromRgba(rgba.data, rgba.width, rgba.height);
  const text = decoded?.text?.trim() ?? '';
  return text.length > 0 ? text : null;
}

export const QrScannerInput: Component<QrScannerInputProps> = (props) => {
  const [cameraActive, setCameraActive] = createSignal(false);
  const [scanBusy, setScanBusy] = createSignal(false);
  const [scanStatus, setScanStatus] = createSignal<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);

  let videoRef: HTMLVideoElement | undefined;
  let imageInputRef: HTMLInputElement | undefined;
  let activeStream: MediaStream | null = null;
  let scanTimerId: number | undefined;
  let destroyed = false;

  const stopCameraScan = () => {
    if (scanTimerId !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(scanTimerId);
      scanTimerId = undefined;
    }
    if (activeStream) {
      for (const track of activeStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      activeStream = null;
    }
    if (videoRef) {
      try {
        videoRef.srcObject = null;
      } catch {
        // ignore
      }
    }
    setCameraActive(false);
  };

  onCleanup(() => {
    destroyed = true;
    stopCameraScan();
  });

  const acceptDecodedValue = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (props.validate && !props.validate(trimmed)) {
      const expected = props.expectedFormatLabel || 'AGORA98 pairing URI';
      setScanStatus({
        kind: 'err',
        text: `QR code detected, but it is not a valid ${expected}.`,
      });
      return false;
    }
    props.onScan(trimmed);
    setScanStatus({ kind: 'ok', text: 'QR code scanned and loaded.' });
    return true;
  };

  const startCameraScan = async () => {
    setScanStatus(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setScanStatus({
        kind: 'err',
        text: 'Camera access is unavailable in this environment. Paste the code or load a QR image instead.',
      });
      return;
    }

    stopCameraScan();
    setScanBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (destroyed) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      activeStream = stream;
      setCameraActive(true);
      setScanStatus({ kind: 'info', text: 'Point camera at the AGORA98 QR code...' });

      queueMicrotask(() => {
        if (!videoRef || !activeStream) return;
        videoRef.srcObject = activeStream;
        void videoRef.play().catch(() => undefined);
      });

      const pollFrame = async () => {
        if (destroyed || !activeStream) return;
        const hidden = typeof document !== 'undefined' && document.hidden;
        if (!hidden) {
          try {
            if (videoRef && videoRef.readyState >= 2 && videoRef.videoWidth > 0) {
              const decoded = await decodeQrFromImageSource(videoRef);
              if (decoded && acceptDecodedValue(decoded)) {
                stopCameraScan();
                return;
              }
            }
          } catch {
            // Transient frame read errors are safe to retry on next tick
          }
        }
        if (!destroyed && activeStream && typeof window !== 'undefined') {
          const eco = typeof document !== 'undefined' && document.documentElement.dataset.nt98Eco === '1';
          const delayMs = hidden ? 600 : eco ? 320 : 180;
          scanTimerId = window.setTimeout(() => {
            void pollFrame();
          }, delayMs);
        }
      };

      if (typeof window !== 'undefined') {
        scanTimerId = window.setTimeout(() => {
          void pollFrame();
        }, 250);
      }
    } catch (err) {
      stopCameraScan();
      setScanStatus({
        kind: 'err',
        text:
          err instanceof Error
            ? `Camera QR scan failed: ${err.message}`
            : 'Unable to access camera for QR scanning.',
      });
    } finally {
      setScanBusy(false);
    }
  };

  const handleImageFileSelected = async (file: File | undefined | null) => {
    if (!file) return;
    setScanStatus(null);
    setScanBusy(true);
    try {
      let source: ImageBitmap | HTMLImageElement | null = null;
      let revokeUrl: string | null = null;
      try {
        if (typeof createImageBitmap === 'function') {
          source = await createImageBitmap(file);
        } else {
          revokeUrl = URL.createObjectURL(file);
          source = await new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('Could not decode selected image file.'));
            img.src = revokeUrl!;
          });
        }
        const decoded = await decodeQrFromImageSource(source);
        if (!decoded) {
          setScanStatus({
            kind: 'err',
            text: 'No QR code was found in the selected image.',
          });
        } else {
          acceptDecodedValue(decoded);
        }
      } finally {
        if (source && 'close' in source && typeof source.close === 'function') {
          try {
            source.close();
          } catch {
            // ignore
          }
        }
        if (revokeUrl) URL.revokeObjectURL(revokeUrl);
      }
    } catch (err) {
      setScanStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to read QR code from image.',
      });
    } finally {
      setScanBusy(false);
    }
  };

  const btnStyle = () =>
    props.mobile
      ? { 'min-height': '48px', flex: '1 1 auto', 'font-size': '13px' }
      : { 'font-size': '11px' };

  const prefix = () => props.testIdPrefix || 'nt98-qr-scanner';

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        data-testid={`${prefix()}-image-input`}
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          void handleImageFileSelected(file);
          e.currentTarget.value = '';
        }}
      />

      <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
        <Show
          when={!cameraActive()}
          fallback={
            <button
              type="button"
              class="win98-btn win98-btn-danger"
              data-testid={`${prefix()}-stop-camera`}
              style={btnStyle()}
              onClick={stopCameraScan}
            >
              Stop Camera Scan
            </button>
          }
        >
          <button
            type="button"
            class="win98-btn win98-btn-primary"
            data-testid={`${prefix()}-camera-btn`}
            style={btnStyle()}
            disabled={scanBusy()}
            onClick={() => void startCameraScan()}
          >
            <Nt98Icon name="video" /> {scanBusy() ? 'Starting Camera...' : 'Scan QR (Camera)'}
          </button>
        </Show>

        <button
          type="button"
          class="win98-btn"
          data-testid={`${prefix()}-image-btn`}
          style={btnStyle()}
          disabled={scanBusy()}
          onClick={() => imageInputRef?.click()}
        >
          <Nt98Icon name="paperclip" /> Scan QR Image
        </button>
      </div>

      <Show when={cameraActive()}>
        <div
          class="win98-inset"
          style={{
            position: 'relative',
            width: '100%',
            'max-width': '280px',
            'aspect-ratio': '4 / 3',
            overflow: 'hidden',
            'background-color': '#000',
          }}
        >
          <video
            ref={videoRef}
            autoplay
            playsinline
            muted
            style={{
              width: '100%',
              height: '100%',
              'object-fit': 'cover',
              display: 'block',
            }}
          />
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: '14%',
              border: '2px solid var(--nt98-status-accent, #00ff66)',
              'pointer-events': 'none',
            }}
          />
        </div>
      </Show>

      <Show when={scanStatus()}>
        {(st) => (
          <div
            class={`nt98-rbac-verdict ${st().kind === 'err' ? 'is-denied' : 'is-ok'}`}
            role="status"
            style={{ 'font-size': '11px' }}
          >
            {st().text}
          </div>
        )}
      </Show>
    </div>
  );
};

export default QrScannerInput;
