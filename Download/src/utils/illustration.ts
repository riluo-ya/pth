/**
 * 曲绘 URL 与加载兜底。
 *
 * 资源仓库的曲绘有三个分辨率分支（illustration / illustrationLowRes / illustrationBlur），
 * 少数歌曲还有按难度区分的曲绘（${songId}_${diff}.png）。
 * 单曲页过去只请求一张 ~1.3MB 的原图：一旦当前加速源对 raw 域名的图片请求失败，
 * 整块 Hero 就会露出错纹背景。这里统一提供「原图 → 低清 → 模糊」以及
 * 「当前加速源 → 备用加速源」的顺序回退。
 */
import { getSource, resolveRawUrlFor, SOURCES, type ResourceSource } from './sources';
import { hasPerDifficultyIllustrations, ILLUSTRATION_DIFFICULTIES } from './resourceUrls';

const REPO = '7aGiven/Phigros_Resource';
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/refs/heads/`;

/** 把仓库内路径按指定加速源转成实际 URL */
export function illustrationUrl(path: string, source: ResourceSource = getSource()): string {
    return resolveRawUrlFor(source, RAW_BASE + path);
}

/** 单曲页 Hero 原图路径（特殊歌曲按选中难度取，默认 AT） */
export function getIllustrationPath(songId: string, difficulty?: string | null): string {
    if (hasPerDifficultyIllustrations(songId)) {
        const diff = difficulty && ILLUSTRATION_DIFFICULTIES.includes(difficulty) ? difficulty : 'AT';
        return `illustration/${songId}_${diff}.png`;
    }
    return `illustration/${songId}.png`;
}

/** 低清曲绘路径（~237KB，适合先显示或作为系统媒体封面）；特殊歌曲没有低清分支 */
export function getLowResIllustrationPath(songId: string): string | null {
    if (hasPerDifficultyIllustrations(songId)) return null;
    return `illustrationLowRes/${songId}.png`;
}

/** 模糊缩略图路径（~57KB，列表缩略图首选；特殊歌曲用 AT 变体） */
export function getBlurIllustrationPath(songId: string): string {
    if (hasPerDifficultyIllustrations(songId)) {
        return `illustrationBlur/${songId}_AT.png`;
    }
    return `illustrationBlur/${songId}.png`;
}

/**
 * 单曲页按优先级排列的曲绘候选 URL。
 * 第一轮走当前加速源（原图、低清、模糊）；若都失败，再用国内可用的备用源兜底，
 * 避免某个代理只支持文本、不缓存图片时整页无图。
 */
export function getIllustrationCandidates(songId: string, difficulty?: string | null): string[] {
    const paths = [
        getIllustrationPath(songId, difficulty),
        getLowResIllustrationPath(songId),
        getBlurIllustrationPath(songId),
    ].filter((p): p is string => p !== null);

    const current = getSource();
    const fallbackSources = SOURCES.filter(
        s => s.id !== current.id && (s.kind === 'raw' || s.kind === 'gh')
    );

    return [
        ...paths.map(p => illustrationUrl(p, current)),
        ...fallbackSources.flatMap(source => paths.map(p => illustrationUrl(p, source))),
    ];
}

/** 列表缩略图候选：模糊图优先，失败后依次尝试低清与原图 */
export function getThumbnailCandidates(songId: string): string[] {
    const paths = [
        getBlurIllustrationPath(songId),
        getLowResIllustrationPath(songId),
        getIllustrationPath(songId, 'AT'),
    ].filter((p): p is string => p !== null);
    return paths.map(p => illustrationUrl(p));
}

/**
 * 依次尝试候选 URL，返回第一张成功加载的图片地址。
 * 单个候选带有超时保护，避免某个源长时间挂起导致永远不切换到下一个候选。
 */
export function loadFirstAvailableImage(
    urls: string[],
    isCancelled: () => boolean,
    timeoutMs = 6000
): Promise<string | null> {
    return new Promise(resolve => {
        let index = 0;

        const tryNext = () => {
            if (isCancelled()) {
                resolve(null);
                return;
            }
            if (index >= urls.length) {
                resolve(null);
                return;
            }
            const url = urls[index++];
            const img = new Image();
            let settled = false;

            const finish = (result: string | null) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                img.onload = null;
                img.onerror = null;
                if (result) resolve(result);
                else tryNext();
            };

            const timer = window.setTimeout(() => finish(null), timeoutMs);
            img.onload = () => finish(url);
            img.onerror = () => finish(null);
            img.referrerPolicy = 'no-referrer';
            img.src = url;
        };

        tryNext();
    });
}
