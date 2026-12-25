
import FileSaver from 'file-saver';
import { FileInfo, Song } from '../types';
import { Settings } from '../defaultSettings';
import { sendAllAssetsDownloadNotification, sendChartDownloadNotification } from './api';
import type { FailedFile } from '../worker/export.worker';
import { EMPTY_EXPORT_PROGRESS, type ExportProgress } from './exportProgress';

// Worker interface (matching the worker definition)
interface WorkerResponse {
    type: 'progress' | 'bulkProgress' | 'complete' | 'error';
    progress?: number;
    detail?: ExportProgress;
    currentFile?: string;
    action?: 'Downloading' | 'Zipping' | 'Waiting';
    songsLeft?: number;
    percent?: number;
    speed?: number;
    loaded?: number;
    total?: number;
    blob?: Blob;
    fileName?: string;
    chartId?: string;
    error?: string;
    failedFiles?: FailedFile[];
}

type ExportMessage =
    | { type: 'exportAllAssets'; files: FileInfo[]; selectedSong: Song; githubToken?: string }
    | { type: 'exportChart'; files: FileInfo[]; selectedSong: Song; selectedDifficulty: string | null; difficulties?: string[]; settings: Settings; githubToken?: string }
    | { type: 'exportBulkAssets'; songs: Song[]; delaySeconds: number; difficultyScope?: string[] | null; packaging?: 'per-difficulty' | 'raw'; settings?: Settings; githubToken?: string };

export type BulkProgressHandler = (
    currentFile: string,
    action: 'Downloading' | 'Zipping' | 'Waiting',
    songsLeft: number,
    percent?: number,
    speed?: number,
    loaded?: number,
    total?: number
) => void;

const runWorker = (
    message: ExportMessage,
    onProgress?: (detail: ExportProgress) => void,
    onBulkProgress?: BulkProgressHandler,
    signal?: AbortSignal
): Promise<{ blob: Blob, fileName: string, chartId?: string, failedFiles?: FailedFile[] }> => {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('../worker/export.worker.ts', import.meta.url), { type: 'module' });

        const onAbort = () => {
            worker.terminate();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
        };

        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort);
        }

        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
            const { type, progress, detail, currentFile, action, songsLeft, percent, speed, loaded, total, blob, fileName, chartId, failedFiles, error } = event.data;

            if (type === 'progress' && onProgress) {
                onProgress(detail ?? { ...EMPTY_EXPORT_PROGRESS, percent: progress ?? 0 });
            } else if (type === 'bulkProgress' && currentFile && action && songsLeft !== undefined && onBulkProgress) {
                onBulkProgress(currentFile, action, songsLeft, percent, speed, loaded, total);
            } else if (type === 'complete' && blob && fileName) {
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve({ blob, fileName, chartId, failedFiles });
                worker.terminate();
            } else if (type === 'error') {
                if (signal) signal.removeEventListener('abort', onAbort);
                reject(new Error(error || 'Unknown worker error'));
                worker.terminate();
            }
        };

        worker.onerror = (error) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(error);
            worker.terminate();
        };

        worker.postMessage(message);
    });
};

export const exportAllAssets = async (
    files: FileInfo[],
    selectedSong: Song,
    settings: Settings,
    onProgress: (detail: ExportProgress) => void
) => {
    try {
        const { blob, fileName } = await runWorker({
            type: 'exportAllAssets',
            files,
            selectedSong,
            githubToken: settings.githubToken
        }, onProgress);

        FileSaver.saveAs(blob, fileName);

        if (!settings.disableDiscordNotifications) {
            sendAllAssetsDownloadNotification(selectedSong.name);
        }
    } catch (error) {
        console.error("Export failed:", error);
        throw error;
    }
};

export const exportChart = async (
    files: FileInfo[],
    selectedSong: Song,
    selectedDifficulty: string | null,
    settings: Settings,
    onProgress: (detail: ExportProgress) => void,
    difficulties?: string[]
) => {
    try {
        const { blob, fileName, chartId } = await runWorker({
            type: 'exportChart',
            files,
            selectedSong,
            selectedDifficulty,
            difficulties,
            settings,
            githubToken: settings.githubToken
        }, onProgress);

        FileSaver.saveAs(blob, fileName);

        if (!settings.disableDiscordNotifications) {
            // 未指定难度时导出的是全部难度，通知里如实反映
            sendChartDownloadNotification(selectedSong.name, selectedDifficulty || 'ALL', chartId || 'Unknown');
        }
    } catch (error) {
        console.error("Export failed:", error);
        throw error;
    }
};

export const exportBulkAssets = async (
    songs: Song[],
    delaySeconds: number,
    onBulkProgress: BulkProgressHandler,
    signal?: AbortSignal,
    fileNameOverride?: string,
    difficultyScope?: string[] | null,
    packaging: 'per-difficulty' | 'raw' = 'per-difficulty',
    settings?: Settings
): Promise<FailedFile[]> => {
    try {
        const { blob, fileName, failedFiles } = await runWorker({
            type: 'exportBulkAssets',
            songs,
            delaySeconds,
            difficultyScope,
            packaging,
            settings,
            githubToken: settings?.githubToken ?? ''
        }, undefined, onBulkProgress, signal);

        FileSaver.saveAs(blob, fileNameOverride || fileName);
        return failedFiles || [];
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            console.log("Bulk export cancelled.");
            return [];
        }
        console.error("Bulk export failed:", error);
        throw error;
    }
};
