/** 导出进度上报的公共类型与格式化工具（主线程与 UI 共用） */

export type ExportPhase = 'preparing' | 'downloading' | 'zipping' | 'waiting';

export interface ExportProgress {
    /** 总体进度 0–100 */
    percent: number;
    /** 当前阶段 */
    phase: ExportPhase;
    /** 当前下载速度，单位字节/秒；非下载阶段或未知时为 0 */
    speed: number;
    /** 已下载字节数（本次导出累计） */
    loaded: number;
    /** 已知总字节数；上游未提供 Content-Length 时为 0 */
    total: number;
    /** 当前正在处理的文件或步骤描述 */
    currentFile: string;
    /** 计数说明，如「2 / 4」或「第 1 / 3 包」 */
    step?: string;
}

export interface ExportState {
    type: 'chart' | 'phira' | null;
    /** 与 detail.percent 保持一致，供旧调用方直接读取 */
    progress: number;
    detail: ExportProgress;
}

export const EMPTY_EXPORT_PROGRESS: ExportProgress = {
    phase: 'preparing',
    percent: 0,
    speed: 0,
    loaded: 0,
    total: 0,
    currentFile: '',
};

export const PHASE_LABEL: Record<ExportPhase, string> = {
    preparing: '准备中',
    downloading: '下载中',
    zipping: '打包压缩中',
    waiting: '等待中',
};

/** 格式化传输速率，保留 1 位小数 */
export function formatSpeed(bytesPerSecond: number): string {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
    if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
    if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

/** 格式化字节数 */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
