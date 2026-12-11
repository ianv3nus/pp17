import { PROJECT_SAMPLE_RATE, resampleFloat32Sinc } from '../audio/AudioStandard';
import { CassetteState, SparseTapeMedium, TAPE_CHUNK_SAMPLES } from './Cassette';
import { TASCAM_244_CASSETTE_FORMAT } from './CassetteFormat';

export interface SerializedSparseChunk {
  trackIndex: number;
  chunkId: number;
  base64Float32: string;
}

export interface StoredCassetteBundle {
  state: CassetteState;
  sampleRate: number;
  chunks: SerializedSparseChunk[];
  updatedAtMs: number;
}

export interface PortableCassettePackage {
  packageType: 'tascam-244-cassette';
  schemaVersion: 1;
  exportedAtIso: string;
  bundle: StoredCassetteBundle;
}

export function float32ToBase64(arr: Float32Array): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToFloat32(b64: string): Float32Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Float32Array(bytes.buffer);
}

export function serializeTapeMediumToChunks(
  tape: SparseTapeMedium,
  maxActiveSeconds = 1350,
  sampleRate = PROJECT_SAMPLE_RATE
): SerializedSparseChunk[] {
  const result: SerializedSparseChunk[] = [];
  const maxSamples = Math.min(tape.totalSamplesPerTrack, Math.floor(maxActiveSeconds * sampleRate));
  const scratch = new Float32Array(TAPE_CHUNK_SAMPLES);

  for (let t = 0; t < 4; t++) {
    const chunkIds = tape.getAllocatedChunkIds(t);
    if (chunkIds.length === 0) continue;
    for (const chunkId of chunkIds) {
      const start = chunkId * TAPE_CHUNK_SAMPLES;
      if (start >= maxSamples) break;
      const len = Math.min(TAPE_CHUNK_SAMPLES, maxSamples - start);
      tape.readBlock(t, start, scratch, len);
      let hasSignal = false;
      for (let i = 0; i < len; i++) {
        if (Math.abs(scratch[i]) > 1e-7) {
          hasSignal = true;
          break;
        }
      }
      if (hasSignal) {
        result.push({
          trackIndex: t,
          chunkId,
          base64Float32: float32ToBase64(scratch.subarray(0, len)),
        });
      }
    }
  }
  return result;
}

export function serializeSpecificTapeChunks(
  tape: SparseTapeMedium,
  keys: ReadonlyArray<{ trackIndex: number; chunkId: number }>
): SerializedSparseChunk[] {
  const result: SerializedSparseChunk[] = [];
  const scratch = new Float32Array(TAPE_CHUNK_SAMPLES);
  for (const k of keys) {
    const start = k.chunkId * TAPE_CHUNK_SAMPLES;
    if (start >= tape.totalSamplesPerTrack) continue;
    const len = Math.min(TAPE_CHUNK_SAMPLES, tape.totalSamplesPerTrack - start);
    tape.readBlock(k.trackIndex, start, scratch, len);
    result.push({
      trackIndex: k.trackIndex,
      chunkId: k.chunkId,
      base64Float32: float32ToBase64(scratch.subarray(0, len)),
    });
  }
  return result;
}

/**
 * Normalizes legacy cassette metadata (e.g. packages saved at 1⅞ ips with durationMinutes=30
 * on 85.725 m tape) to remain physically coherent with the machine's tape speed (3¾ ips),
 * while preserving original historical values in legacyMetadata and leaving already-coherent
 * custom configurations untouched.
 */
export function normalizeCassetteBundleForSpeed(
  bundle: StoredCassetteBundle,
  nominalSpeedMetersPerSec = TASCAM_244_CASSETTE_FORMAT.nominalSpeedMetersPerSec,
  targetSampleRate = PROJECT_SAMPLE_RATE
): StoredCassetteBundle {
  const clonedState = JSON.parse(JSON.stringify(bundle.state)) as CassetteState;
  const speed = Math.max(1e-6, nominalSpeedMetersPerSec);
  const totalLengthMeters =
    typeof clonedState.totalLengthMeters === 'number' &&
    Number.isFinite(clonedState.totalLengthMeters) &&
    clonedState.totalLengthMeters > 0
      ? clonedState.totalLengthMeters
      : (clonedState.lengthCode === 'C-90' ? 22.5 : 15) * 60 * speed;

  clonedState.totalLengthMeters = totalLengthMeters;
  const physicalDurationMinutes = totalLengthMeters / (speed * 60);
  const existingDuration = clonedState.durationMinutes;
  const durationDiff =
    typeof existingDuration === 'number' && Number.isFinite(existingDuration)
      ? Math.abs(existingDuration - physicalDurationMinutes)
      : Infinity;

  const sourceRate =
    typeof bundle.sampleRate === 'number' && Number.isFinite(bundle.sampleRate) && bundle.sampleRate > 0
      ? bundle.sampleRate
      : targetSampleRate;
  const rateDiffers = Math.abs(sourceRate - targetSampleRate) >= 0.5;

  if (durationDiff > 0.05 || rateDiffers) {
    const prevLegacy = clonedState.legacyMetadata;
    clonedState.legacyMetadata = {
      originalDurationMinutes:
        prevLegacy?.originalDurationMinutes ??
        (typeof existingDuration === 'number' && Number.isFinite(existingDuration)
          ? existingDuration
          : undefined),
      originalTotalLengthMeters: prevLegacy?.originalTotalLengthMeters ?? bundle.state.totalLengthMeters,
      originalSampleRate: prevLegacy?.originalSampleRate ?? (rateDiffers ? sourceRate : undefined),
      migratedAtIso: prevLegacy?.migratedAtIso ?? new Date().toISOString(),
      note:
        prevLegacy?.note ??
        (durationDiff > 0.05
          ? `Duración normalizada desde ${existingDuration} min a ${Number(physicalDurationMinutes.toFixed(4))} min según longitud física ${totalLengthMeters} m @ ${speed} m/s.`
          : `Frecuencia de muestreo adaptada desde ${sourceRate} Hz a ${targetSampleRate} Hz.`),
    };
  }

  if (durationDiff > 0.05) {
    clonedState.durationMinutes = Number(physicalDurationMinutes.toFixed(4));
  }

  const pos = clonedState.currentPositionMeters;
  clonedState.currentPositionMeters =
    typeof pos === 'number' && Number.isFinite(pos)
      ? Math.max(0, Math.min(totalLengthMeters, pos))
      : 0;

  return {
    state: clonedState,
    sampleRate: sourceRate,
    chunks: bundle.chunks,
    updatedAtMs: bundle.updatedAtMs,
  };
}

export function restoreTapeMediumFromChunks(
  state: CassetteState,
  chunks: readonly SerializedSparseChunk[],
  sampleRate = PROJECT_SAMPLE_RATE,
  nominalSpeedMetersPerSec = TASCAM_244_CASSETTE_FORMAT.nominalSpeedMetersPerSec,
  sourceSampleRate?: number
): SparseTapeMedium {
  const tape = new SparseTapeMedium(
    state.totalLengthMeters,
    nominalSpeedMetersPerSec,
    sampleRate
  );
  const needsResample =
    typeof sourceSampleRate === 'number' &&
    Number.isFinite(sourceSampleRate) &&
    sourceSampleRate > 0 &&
    Math.abs(sourceSampleRate - sampleRate) >= 0.5;

  if (!needsResample) {
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const data = base64ToFloat32(c.base64Float32);
      tape.writeOwnedChunk(c.trackIndex, c.chunkId, data);
    }
    return tape;
  }

  const ratio = sampleRate / sourceSampleRate;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const srcData = base64ToFloat32(c.base64Float32);
    if (srcData.length === 0) continue;
    let firstNonZero = -1;
    let lastNonZero = -1;
    for (let s = 0; s < srcData.length; s++) {
      if (srcData[s] !== 0) {
        if (firstNonZero < 0) firstNonZero = s;
        lastNonZero = s;
      }
    }
    if (firstNonZero < 0) continue;
    const padStart = Math.max(0, firstNonZero - 16);
    const padEnd = Math.min(srcData.length, lastNonZero + 17);
    const activeSlice = srcData.subarray(padStart, padEnd);
    const resampled = resampleFloat32Sinc(activeSlice, sourceSampleRate, sampleRate);
    const targetStartSample = Math.round((c.chunkId * TAPE_CHUNK_SAMPLES + padStart) * ratio);
    tape.writeBlock(c.trackIndex, targetStartSample, resampled, resampled.length);
  }
  return tape;
}

export function exportPortableCassettePackage(
  state: CassetteState,
  tape: SparseTapeMedium,
  sampleRate = PROJECT_SAMPLE_RATE
): string {
  const maxActiveSeconds = Math.max(
    state.durationMinutes * 60,
    tape.totalSamplesPerTrack / Math.max(1, sampleRate)
  );
  const pkg: PortableCassettePackage = {
    packageType: 'tascam-244-cassette',
    schemaVersion: 1,
    exportedAtIso: new Date().toISOString(),
    bundle: {
      state,
      sampleRate,
      chunks: serializeTapeMediumToChunks(tape, maxActiveSeconds, sampleRate),
      updatedAtMs: Date.now(),
    },
  };
  return JSON.stringify(pkg);
}

export function parsePortableCassettePackage(jsonText: string): StoredCassetteBundle {
  const parsed = JSON.parse(jsonText) as PortableCassettePackage;
  if (parsed?.packageType !== 'tascam-244-cassette' || !parsed.bundle?.state) {
    throw new Error('El archivo no es un paquete válido de cassette CATSAM 244.');
  }
  return parsed.bundle;
}
