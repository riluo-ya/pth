import React from 'react';
import { FileInfo, Song } from '../types';
import { getExtraChart, getExtraCharts } from '../extraCharts';
import { DIFFICULTY_ORDER, getDifficultyColor } from '../utils/difficulty';
import { estimateExportZipSize, formatEstimate } from '../utils/exportEstimate';
import { useSettings } from '../contexts/SettingsContext';

interface DifficultySelectorProps {
    difficulties: string[];
    selectedDifficulty: string | null;
    onSelectDifficulty: (difficulty: string) => void;
    selectedSong: Song | null;
    /** 可选：传入文件列表后显示每个难度的导出体积估算（与上游一致） */
    files?: FileInfo[];
    /** 需要提醒用户先选难度时，给整组加红色描边并抖动 */
    highlight?: boolean;
}

/** 桌面端难度卡片：始终显示四个标准槽位 + 实际存在的额外谱面（如 SP），与上游一致 */
export const DifficultySelector: React.FC<DifficultySelectorProps> = ({
    difficulties,
    selectedDifficulty,
    onSelectDifficulty,
    selectedSong,
    files,
    highlight,
}) => {
    const { settings } = useSettings();

    if (difficulties.length === 0) {
        return null;
    }

    const songId = selectedSong?.id ?? '';
    const slots: string[] = [...DIFFICULTY_ORDER, ...getExtraCharts(songId).map(e => e.difficulty)];

    return (
        <div className="flex flex-col gap-2.5">
            <span className="font-mono text-[10px] font-medium tracking-[.14em] text-slate-500">
                可选难度
            </span>
            <div
                className={`grid grid-cols-2 ${slots.length > 4 ? 'sm:grid-cols-5' : 'sm:grid-cols-4'} gap-2.5 ${highlight ? 'animate-shake' : ''}`}
                role="radiogroup"
                aria-label="难度"
            >
                {slots.map(diff => {
                    const available = difficulties.includes(diff);
                    const selected = available && diff === selectedDifficulty;
                    const color = getDifficultyColor(diff);
                    const key = diff as keyof Song['charters'];
                    const extra = getExtraChart(songId, diff);
                    const level = selectedSong?.difficulties?.[key] ?? extra?.level;
                    const charter = selectedSong?.charters?.[key];
                    const tooltip = [
                        extra?.tooltip,
                        settings.advancedInfo && charter ? `谱师：${charter}` : null,
                    ].filter(Boolean).join('\n');
                    const estimate = files && available
                        ? estimateExportZipSize(files, diff, settings.exportIllustrationType)
                        : null;
                    return (
                        <button
                            key={diff}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={!available}
                            onClick={() => onSelectDifficulty(diff)}
                            title={tooltip || undefined}
                            className="px-4 py-3.5 rounded-[10px] border backdrop-blur-sm flex flex-wrap items-baseline justify-between transition-colors hover:bg-white/[.04] disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                            style={{
                                borderColor: highlight
                                    ? '#f87171'
                                    : selected
                                      ? '#ffffff'
                                      : 'rgba(255,255,255,0.08)',
                                background: selected ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.015)',
                            }}
                        >
                            <span className="font-bold text-[15px] tracking-[.08em]" style={{ color }}>
                                {diff}
                            </span>
                            <span
                                className={`text-[26px] font-semibold leading-none ${selected ? 'text-white' : 'text-slate-500'}`}
                            >
                                {available ? (level ?? '?') : 'N/A'}
                            </span>
                            {estimate !== null && (
                                <span
                                    className="basis-full mt-1.5 font-mono text-[11px] text-slate-500 text-left"
                                    title="导出谱面包预估大小（谱面 + 曲绘 + 音频）"
                                >
                                    {formatEstimate(estimate)}
                                </span>
                            )}
                        </button>
                    );
                })}
            </div>
        </div>
    );
};
