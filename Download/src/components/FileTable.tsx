import React, { useState, useEffect, useCallback } from 'react';
import { Spinner } from './Spinner';
import { AssetDownloadWarningPopup } from './AssetDownloadWarningPopup';
import { Song, FileInfo } from '../types';
import { probeUrl, sendAssetDownloadNotification } from '../utils/api';
import { ghRaw } from '../utils/sources';
import { getLowResIllustrationPath, illustrationUrl } from '../utils/illustration';
import { resourceFetch } from '../utils/githubAuth';
import { DIFFICULTY_ORDER, getDifficultyColor } from '../utils/difficulty';
import { getChartDifficulty } from '../hooks/useSongFiles';
import { hasPerDifficultyIllustrations, ILLUSTRATION_DIFFICULTIES } from '../utils/resourceUrls';
import { getExtraCharts } from '../extraCharts';
import { useResourceError } from '../contexts/ResourceErrorContext';
import { ArrowDownTrayIcon, InformationCircleIcon } from './Icons';
import { useSettings } from '../contexts/SettingsContext';

interface FileTableProps {
    selectedSong: Song | null;
    onFilesFound: (files: FileInfo[]) => void;
    /** 与上游一致：手机端用更大的触控区与预览 */
    variant?: 'default' | 'mobile';
}

// 与上游一致的分辨率标注
const RESOLUTIONS: Record<string, string> = {
    'Illustration': '2048×1080',
    'Illustration (Low-Res)': '512×270',
    'Illustration (Blur)': '256×135',
};

const formatBytes = (bytes?: number): string => {
    if (!bytes) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const getDownloadName = (file: FileInfo, song: Song) =>
    file.type.startsWith('Chart') ? `Chart_${song.id}_${file.name}` : file.name;

export const FileTable: React.FC<FileTableProps> = ({ selectedSong, onFilesFound, variant = 'default' }) => {
    const mobile = variant === 'mobile';
    const { settings } = useSettings();
    const { reportResourceError } = useResourceError();
    const [files, setFiles] = useState<FileInfo[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null);

    const [showAssetWarning, setShowAssetWarning] = useState(false);
    const [pendingDownload, setPendingDownload] = useState<{ file: FileInfo; name: string } | null>(null);

    const executeDownload = useCallback(async (file: FileInfo, downloadName: string) => {
        if (downloadingUrl || !selectedSong) return;
        setDownloadingUrl(file.url);
        try {
            const response = await resourceFetch(file.url, { referrerPolicy: 'no-referrer' });
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            const blob = await response.blob();
            const blobUrl = window.URL.createObjectURL(blob);

            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = downloadName;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            window.URL.revokeObjectURL(blobUrl);

            if (!settings.disableDiscordNotifications) {
                sendAssetDownloadNotification(selectedSong.name, file.type);
            }
        } catch (error) {
            console.error('Download failed:', error);
            reportResourceError(
                `下载「${file.name}」失败。`,
                () => executeDownload(file, downloadName),
                error instanceof Error ? error.message : String(error)
            );
        } finally {
            setDownloadingUrl(null);
        }
    }, [downloadingUrl, selectedSong, settings.disableDiscordNotifications, reportResourceError]);

    const handleDownloadClick = (file: FileInfo) => {
        if (!selectedSong) return;

        const downloadName = getDownloadName(file, selectedSong);

        if (file.type.startsWith('Chart') && !localStorage.getItem('phigrosDownloader_assetWarningShown')) {
            setPendingDownload({ file, name: downloadName });
            setShowAssetWarning(true);
            return;
        }

        executeDownload(file, downloadName);
    };

    const handleWarningConfirm = () => {
        localStorage.setItem('phigrosDownloader_assetWarningShown', 'true');
        setShowAssetWarning(false);
        if (pendingDownload) {
            executeDownload(pendingDownload.file, pendingDownload.name);
            setPendingDownload(null);
        }
    };

    const handleWarningCancel = () => {
        setShowAssetWarning(false);
        setPendingDownload(null);
    };

    useEffect(() => {
        if (!selectedSong) {
            setFiles([]);
            onFilesFound([]);
            return;
        }

        const abortController = new AbortController();

        const fetchFiles = async () => {
            setIsLoading(true);
            setFiles([]);
            onFilesFound([]);
            const songId = selectedSong.id;

            const filesToFind: Promise<FileInfo | null>[] = [];

            // HEAD 探测同时带回文件大小；已知存在的谱面只补一个体积，
            // 就算探测失败也保留该条目，不至于把整张表清空。
            const probe = async (file: FileInfo): Promise<FileInfo | null> => {
                if (abortController.signal.aborted) return null;
                const { exists, size } = await probeUrl(file.url);
                return exists ? { ...file, size: size ?? undefined } : null;
            };
            const withSize = async (file: FileInfo): Promise<FileInfo> => {
                if (abortController.signal.aborted) return file;
                const { size } = await probeUrl(file.url);
                return { ...file, size: size ?? undefined };
            };
            const branch = (name: string) => ghRaw(`7aGiven/Phigros_Resource/refs/heads/${name}`);

            filesToFind.push(probe({
                type: 'Illustration', name: `${songId}.png`,
                url: branch(`illustration/${songId}.png`),
            }));

            if (hasPerDifficultyIllustrations(songId)) {
                ILLUSTRATION_DIFFICULTIES.forEach(diff => {
                    filesToFind.push(probe({
                        type: `Illustration (${diff})`, name: `${songId}_${diff}.png`,
                        url: branch(`illustration/${songId}_${diff}.png`),
                    }));
                });
            }

            filesToFind.push(probe({
                type: 'Illustration (Low-Res)', name: `${songId}.png`,
                url: branch(`illustrationLowRes/${songId}.png`),
            }));
            filesToFind.push(probe({
                type: 'Illustration (Blur)', name: `${songId}.png`,
                url: branch(`illustrationBlur/${songId}.png`),
            }));

            filesToFind.push(probe({
                type: 'Audio', name: `${songId}.ogg`,
                url: branch(`music/${songId}.ogg`),
            }));

            DIFFICULTY_ORDER.forEach(diff => {
                const file: FileInfo = {
                    type: `Chart (${diff})`,
                    name: `${diff}.json`,
                    url: branch(`chart/${songId}.0/${diff}.json`),
                };
                if (!selectedSong.difficulties) {
                    filesToFind.push(probe(file));
                } else if (selectedSong.difficulties[diff]) {
                    filesToFind.push(withSize(file));
                }
            });

            getExtraCharts(songId).forEach(extra => {
                const fileName = `${extra.difficulty}.json`;
                filesToFind.push(withSize({
                    type: `Chart (${extra.difficulty})`,
                    name: fileName,
                    url: branch(`chart/${songId}.0/${fileName}`),
                    tooltip: extra.tooltip,
                }));
            });

            try {
                const results = await Promise.all(filesToFind);
                if (abortController.signal.aborted) return;

                const foundFiles = results.filter((file): file is FileInfo => file !== null);

                onFilesFound(foundFiles);
                setFiles(foundFiles);
            } catch (error) {
                if (!abortController.signal.aborted) {
                    console.error('Error fetching files:', error);
                }
            } finally {
                if (!abortController.signal.aborted) {
                    setIsLoading(false);
                }
            }
        };

        fetchFiles();

        return () => {
            abortController.abort();
        };
    }, [selectedSong, onFilesFound]);

    const translateFileType = (type: string): string => {
        const chartDiff = type.match(/^Chart \(([^)]+)\)$/)?.[1] ?? null;
        if (chartDiff) return `谱面 · ${chartDiff}`;
        if (type === 'Audio') return '音频';
        if (type === 'Illustration') return '曲绘（原图）';
        if (type === 'Illustration (Low-Res)') return '曲绘（低分辨率）';
        if (type === 'Illustration (Blur)') return '曲绘（模糊）';
        const perDiff = type.match(/^Illustration \((EZ|HD|IN|AT)\)$/);
        if (perDiff) return `曲绘（${perDiff[1]}）`;
        return type;
    };

    // 与上游同构：分组展示「曲绘 / 音频 / 谱面」，手机端隐藏体积列并在副行显示格式
    const previewBox = mobile ? 'w-14' : 'w-12 sm:w-16';

    const renderPreview = (file: FileInfo) => {
        const chartDiff = file.type.match(/^Chart \(([^)]+)\)$/)?.[1] ?? null;
        if (chartDiff) {
            const color = getDifficultyColor(chartDiff);
            return (
                <div
                    className={`${previewBox} h-[34px] rounded-[5px] border flex items-center justify-center flex-shrink-0`}
                    style={{ borderColor: `${color}55` }}
                >
                    <span className={`font-bold tracking-[.06em] ${mobile ? 'text-xs' : 'text-[13px]'}`} style={{ color }}>
                        {chartDiff}
                    </span>
                </div>
            );
        }
        if (file.type === 'Audio') {
            return (
                <div className={`${previewBox} h-[34px] rounded-[5px] bg-[rgba(34,211,238,.08)] flex items-center justify-center flex-shrink-0`}>
                    <svg width="16" height="16" fill="#22d3ee" viewBox="0 0 24 24"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z" /></svg>
                </div>
            );
        }
        const lowResPath = selectedSong ? getLowResIllustrationPath(selectedSong.id) : null;
        const src = /^Illustration \((EZ|HD|IN|AT)\)$/.test(file.type)
            ? file.url
            : lowResPath
                ? illustrationUrl(lowResPath)
                : file.url;
        return (
            <div className={`${previewBox} h-[34px] rounded-[5px] overflow-hidden flex-shrink-0 bg-[repeating-linear-gradient(135deg,#1e293b_0_4px,#172033_4px_8px)]`}>
                <img
                    src={src}
                    alt=""
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                    style={file.type === 'Illustration (Blur)' ? { filter: 'blur(2px)' } : undefined}
                />
            </div>
        );
    };

    const describe = (file: FileInfo): { label: string; meta: string } => {
        const chartDiff = getChartDifficulty(file);
        if (chartDiff) return { label: `谱面 · ${chartDiff}`, meta: 'JSON' };
        if (file.type === 'Audio') return { label: '音频', meta: 'OGG' };
        return { label: translateFileType(file.type), meta: RESOLUTIONS[file.type] ?? 'PNG' };
    };

    const mobileMeta = (file: FileInfo): string => {
        if (getChartDifficulty(file)) return `JSON · ${file.name}`;
        if (file.type === 'Audio') return `OGG · ${file.name}`;
        return `PNG · ${RESOLUTIONS[file.type] ?? file.name}`;
    };

    const translateGroup = (label: string) =>
        label === 'ILLUSTRATIONS' ? '曲绘' : label === 'AUDIO' ? '音频' : '谱面';

    const groups = [
        { label: 'ILLUSTRATIONS', items: files.filter(f => f.type.startsWith('Illustration')) },
        { label: 'AUDIO', items: files.filter(f => f.type === 'Audio') },
        { label: 'CHARTS', items: files.filter(f => f.type.startsWith('Chart')) },
    ].filter(g => g.items.length > 0);

    if (isLoading) {
        return (
            <div className="flex items-center justify-center gap-3 text-sm text-slate-400 py-10">
                <Spinner />
                <span>正在检查可用文件…</span>
            </div>
        );
    }

    if (groups.length === 0) {
        return <p className="py-10 text-center text-sm text-slate-500">未找到此歌曲的文件。</p>;
    }

    return (
        <>
            <AssetDownloadWarningPopup
                isOpen={showAssetWarning}
                onConfirm={handleWarningConfirm}
                onCancel={handleWarningCancel}
            />
            <div className={`flex flex-col ${mobile ? 'gap-6' : 'gap-7'}`}>
                {groups.map(group => (
                    <div key={group.label} className="flex flex-col gap-2">
                        <span className="font-mono text-[10px] font-medium tracking-[.14em] text-slate-500">
                            {translateGroup(group.label)}
                        </span>
                        <div className="flex flex-col rounded-xl border border-white/[.07] bg-white/[.02] overflow-hidden backdrop-blur-sm">
                            {group.items.map((file, i) => {
                                const { label, meta } = describe(file);
                                const isDownloadingThis = downloadingUrl === file.url;
                                return (
                                    <div
                                        key={file.url}
                                        className={`grid items-center ${mobile ? 'grid-cols-[56px_minmax(0,1fr)_44px] gap-3 pl-3 pr-1.5 py-2.5' : 'grid-cols-[48px_minmax(0,1fr)_36px] sm:grid-cols-[64px_minmax(0,1fr)_auto_auto_36px] gap-3 sm:gap-4 px-3 py-2.5 hover:bg-[rgba(34,211,238,.04)]'} transition-colors ${i ? 'border-t border-white/[.06]' : ''}`}
                                        title={settings.advancedInfo ? file.url : undefined}
                                    >
                                        {renderPreview(file)}
                                        <div className="flex flex-col min-w-0">
                                            <span className="flex items-center gap-1.5 text-sm leading-[1.3] text-slate-200">
                                                {label}
                                                {file.tooltip && (
                                                    <span title={file.tooltip} className="text-slate-500 hover:text-[#22d3ee] cursor-help">
                                                        <InformationCircleIcon className="w-3.5 h-3.5" />
                                                    </span>
                                                )}
                                            </span>
                                            <span className="font-mono text-[11px] text-slate-500 truncate">
                                                {mobile ? mobileMeta(file) : file.name}
                                            </span>
                                        </div>
                                        {!mobile && <span className="hidden sm:block font-mono text-[11px] text-slate-500">{meta}</span>}
                                        {!mobile && <span className="hidden sm:block font-mono text-[11px] text-slate-600 min-w-14 text-right">{formatBytes(file.size)}</span>}
                                        <button
                                            type="button"
                                            onClick={() => handleDownloadClick(file)}
                                            disabled={!!downloadingUrl}
                                            aria-label={`下载 ${label}`}
                                            title={`下载 ${file.name}`}
                                            className={`${mobile ? 'w-11 h-11 rounded-[10px]' : 'w-9 h-9 rounded-lg'} flex items-center justify-center text-[#22d3ee] hover:bg-[rgba(34,211,238,.12)] transition-colors disabled:cursor-not-allowed ${isDownloadingThis ? '' : 'disabled:opacity-40'}`}
                                        >
                                            {isDownloadingThis ? <Spinner /> : <ArrowDownTrayIcon className={mobile ? 'w-[18px] h-[18px]' : 'w-[17px] h-[17px]'} />}
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </div>
        </>
    );
};
