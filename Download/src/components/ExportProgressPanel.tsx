import React from 'react';
import {
    formatBytes,
    formatSpeed,
    PHASE_LABEL,
    type ExportProgress,
} from '../utils/exportProgress';

interface ExportProgressPanelProps {
    detail: ExportProgress;
    /** 紧凑模式：用于手机端底部导出栏上方 */
    compact?: boolean;
}

/**
 * 导出进度面板：阶段、百分比、进度条、实时下载速度、流量与当前文件。
 * 桌面与手机共用同一套数据与视觉语言，仅通过 compact 调整密度。
 */
export const ExportProgressPanel: React.FC<ExportProgressPanelProps> = ({ detail, compact = false }) => {
    const percent = Math.max(0, Math.min(100, Math.round(detail.percent)));
    const isDownloading = detail.phase === 'downloading';
    const speedText = isDownloading
        ? detail.speed > 0 ? formatSpeed(detail.speed) : '测速中…'
        : '—';
    const sizeText = detail.loaded > 0
        ? detail.total > 0
            ? `${formatBytes(detail.loaded)} / ${formatBytes(detail.total)}`
            : `已下载 ${formatBytes(detail.loaded)}`
        : '';

    return (
        <div
            role="progressbar"
            aria-label="导出进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className={`rounded-[12px] border border-white/[.1] bg-[rgba(12,16,24,.86)] backdrop-blur-md shadow-[0_10px_30px_rgba(0,0,0,.28)] ${
                compact ? 'px-3.5 py-2.5' : 'px-4 py-3'
            }`}
        >
            {/* 第一行：阶段 + 计数 + 百分比 */}
            <div className="flex items-baseline justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#22d3ee] animate-pulse flex-none" />
                    <span className="text-[13px] font-semibold text-slate-100 truncate">
                        {PHASE_LABEL[detail.phase]}
                    </span>
                    {detail.step && (
                        <span className="font-mono text-[11px] text-slate-500 truncate">
                            · {detail.step}
                        </span>
                    )}
                </div>
                <span className="font-mono text-[15px] font-bold text-[#67e8f9] flex-none tabular-nums">
                    {percent}%
                </span>
            </div>

            {/* 进度条 */}
            <div className="mt-2 h-[6px] w-full rounded-full bg-white/[.08] overflow-hidden">
                <div
                    className="h-full rounded-full bg-gradient-to-r from-[#22d3ee] to-[#67e8f9] transition-[width] duration-150 ease-out"
                    style={{ width: `${percent}%` }}
                />
            </div>

            {/* 速度 / 流量 / 当前文件 */}
            <div className="mt-2 flex items-center justify-between gap-3 text-[11px] text-slate-400">
                <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                    <span className="font-mono font-semibold text-[#67e8f9] tabular-nums whitespace-nowrap">
                        {speedText}
                    </span>
                    {sizeText && (
                        <span className="font-mono tabular-nums whitespace-nowrap">{sizeText}</span>
                    )}
                </div>
                {detail.currentFile && (
                    <span
                        className="font-mono text-slate-500 truncate max-w-[45%] text-right"
                        title={detail.currentFile}
                    >
                        {detail.currentFile}
                    </span>
                )}
            </div>
        </div>
    );
};
